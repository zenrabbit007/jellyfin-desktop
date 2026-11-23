#include <QtTest/QtTest>

#include <QCoreApplication>
#include <QSignalSpy>

#include <limits>

#include "../src/preview/PreviewReelComponent.h"
#include "../src/preview/PreviewReelWorker.h"

namespace {
const QByteArray kEbmlMagic = QByteArrayLiteral("\x1A\x45\xDF\xA3");

bool isWebM(const QByteArray& data)
{
  return data.size() > 1024 && data.startsWith(kEbmlMagic);
}

// The pieces of a reel, in the order the worker handed them over.
QByteArray assembleReel(const QSignalSpy& chunkSpy)
{
  QByteArray reel;
  for (const QList<QVariant>& args : chunkSpy) {
    reel.append(QByteArray::fromBase64(args.at(2).toString().toLatin1()));
    if (args.at(3).toBool())
      break;
  }

  return reel;
}

QVector<qint64> chapterStarts(qint64 stepMs, qint64 durationMs)
{
  QVector<qint64> starts;
  for (qint64 start = 0; start < durationMs; start += stepMs)
    starts.append(start);
  return starts;
}
}

///////////////////////////////////////////////////////////////////////////////////////////////////
class TestPreviewReel : public QObject
{
  Q_OBJECT

private slots:
  void testReelShapes();
  void testHeavySourcesGetFewerLongerClips();
  void testEvenSpreadOverTheItem();
  void testGapsStayEven();
  void testChaptersPlaceTheClipsOnTheirContent();
  void testShortItemGetsAShorterReel();
  void testTooShortForAPreview();
  void testClipsDoNotOverlap();
  void testBuildsAReelFromTheStream();
  void testChunksEndOnElementBoundaries();
  void testVeryHeavySourcesGetAShorterReel();
  void testPosterIsAFrameOfTheItem();
  void testComponentDeliversReel();
  void testComponentDeliversPoster();
  void testUsesTheMetadataTheClientAlreadyHas();
  void testCapKeepsTheLeadingClips();
};

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testReelShapes()
{
  const PreviewReelWorker::Shape normal = PreviewReelWorker::normalShape();
  QCOMPARE(normal.clipMs, 1500LL);
  QCOMPARE(normal.maxClips, 6);

  const PreviewReelWorker::Shape heavy = PreviewReelWorker::heavyShape();
  QCOMPARE(heavy.clipMs, 2000LL);
  QCOMPARE(heavy.maxClips, 4);

  // Both reels stay within the ten seconds they are meant to take.
  QVERIFY(normal.clipMs * normal.maxClips <= 10000);
  QVERIFY(heavy.clipMs * heavy.maxClips <= 10000);

  // The thresholds match the seek bar previews: a 4K or high bitrate stream is
  // what makes a seek expensive.
  QCOMPARE(PreviewReelWorker::shapeFor(1080, 8000000).maxClips, normal.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(1439, 24999999).maxClips, normal.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(1440, 0).maxClips, heavy.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(0, 25000000).maxClips, heavy.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(2160, 60000000).clipMs, 2000LL);

  // Unknown metadata is treated as a normal stream.
  QCOMPARE(PreviewReelWorker::shapeFor(0, 0).maxClips, normal.maxClips);
}

void TestPreviewReel::testHeavySourcesGetFewerLongerClips()
{
  const qint64 duration = 40 * 60 * 1000;
  const PreviewReelWorker::Shape heavy = PreviewReelWorker::heavyShape();

  const QVector<PreviewReelWorker::Clip> clips = PreviewReelWorker::pickClips(duration, {}, heavy);

  // Half the seeks of a normal reel, for a reel that is barely shorter.
  QCOMPARE(clips.size(), 4);
  for (const PreviewReelWorker::Clip& clip : clips)
    QCOMPARE(clip.lengthMs, 2000LL);

  // Still spread over the item, still clear of its edges.
  const qint64 margin = duration / 20;
  QVERIFY(clips.first().startMs >= margin);
  QVERIFY(clips.last().startMs + 2000 <= duration - margin);
  for (int index = 1; index < clips.size(); ++index)
    QVERIFY(clips.at(index).startMs >= clips.at(index - 1).startMs + 2000);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testEvenSpreadOverTheItem()
{
  const qint64 duration = 40 * 60 * 1000;

  const QVector<PreviewReelWorker::Clip> clips = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape());

  // Six clips make the reel.
  QCOMPARE(clips.size(), 6);

  qint64 total = 0;
  for (const PreviewReelWorker::Clip& clip : clips) {
    QCOMPARE(clip.lengthMs, PreviewReelWorker::normalShape().clipMs);
    total += clip.lengthMs;
  }
  QCOMPARE(total, 6 * PreviewReelWorker::normalShape().clipMs);
  QVERIFY2(total <= 10000, "The reel is longer than ten seconds");

  // Studio logos and credits are left out.
  const qint64 margin = duration / 20;
  QVERIFY(clips.first().startMs >= margin);
  QVERIFY(clips.last().startMs + PreviewReelWorker::normalShape().clipMs <= duration - margin);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testGapsStayEven()
{
  const qint64 duration = 60 * 60 * 1000;

  const QVector<PreviewReelWorker::Clip> clips = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape());

  QCOMPARE(clips.size(), 6);

  qint64 smallest = std::numeric_limits<qint64>::max();
  qint64 largest = 0;
  for (int index = 1; index < clips.size(); ++index) {
    const qint64 gap = clips.at(index).startMs - clips.at(index - 1).startMs;
    smallest = qMin(smallest, gap);
    largest = qMax(largest, gap);
  }

  // An even spread, not a run of clips at one end of the item.
  QVERIFY2(largest - smallest < 1000, "The clips are not spread over the item");
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testChaptersPlaceTheClipsOnTheirContent()
{
  const qint64 duration = 2 * 60 * 60 * 1000;
  const qint64 chapterLength = 5 * 60 * 1000;

  const QVector<PreviewReelWorker::Clip> clips =
    PreviewReelWorker::pickClips(duration, chapterStarts(chapterLength, duration), PreviewReelWorker::normalShape());

  QCOMPARE(clips.size(), 6);

  // Each clip sits on the middle of a chapter, away from the fade at its edges.
  for (int index = 0; index < clips.size(); ++index) {
    // Two dozen chapters, six clips: an even sample of the chapters.
    const qint64 chapterStart = chapterLength * (index * 24 / 6);
    const qint64 middle = chapterStart + chapterLength / 2;
    const qint64 distance = qAbs(clips.at(index).startMs + PreviewReelWorker::normalShape().clipMs / 2
                                 - middle);
    QVERIFY2(distance < 5000, "A clip does not sit on the middle of its chapter");
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testShortItemGetsAShorterReel()
{
  // A four second clip cannot hold ten clips without repeating itself.
  const QVector<PreviewReelWorker::Clip> clips = PreviewReelWorker::pickClips(4000, {}, PreviewReelWorker::normalShape());

  QCOMPARE(clips.size(), 1);
  QCOMPARE(clips.first().startMs, 1250LL);
  QVERIFY(clips.first().startMs + clips.first().lengthMs <= 4000);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testTooShortForAPreview()
{
  QVERIFY(PreviewReelWorker::pickClips(2000, {}, PreviewReelWorker::normalShape()).isEmpty());
  QVERIFY(PreviewReelWorker::pickClips(0, {}, PreviewReelWorker::normalShape()).isEmpty());
  QVERIFY(PreviewReelWorker::pickClips(-1000, {}, PreviewReelWorker::normalShape()).isEmpty());
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testClipsDoNotOverlap()
{
  // Chapters of a short item sit closer together than one clip: the reel drops
  // them instead of repeating a range to fill itself up.
  const QVector<PreviewReelWorker::Clip> clips =
    PreviewReelWorker::pickClips(12 * 1000, chapterStarts(1000, 12 * 1000), PreviewReelWorker::normalShape());

  QVERIFY(clips.size() > 0);
  QVERIFY2(clips.size() < PreviewReelWorker::normalShape().maxClips,
           "Every chapter produced a clip, so overlapping ranges were kept");
  for (int index = 1; index < clips.size(); ++index) {
    QVERIFY(clips.at(index).startMs
            >= clips.at(index - 1).startMs + PreviewReelWorker::normalShape().clipMs);
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testBuildsAReelFromTheStream()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelWorker worker(false, QString(), QString());
  QSignalSpy chunkSpy(&worker, &PreviewReelWorker::chunk);
  QSignalSpy failedSpy(&worker, &PreviewReelWorker::failed);

  worker.setLatestRequest(1);
  worker.generate(1, QStringLiteral("item|reel"), media, 0, {}, 0, 0, 0);

  QVERIFY2(failedSpy.isEmpty(), qPrintable(failedSpy.value(0).value(2).toString()));
  QVERIFY2(chunkSpy.count() > 0, "The reel was never handed over");

  // Only the last piece says the reel is complete; everything before it is a
  // stream the browser is meant to start playing.
  QCOMPARE(chunkSpy.last().at(3).toBool(), true);
  for (int index = 0; index < chunkSpy.count() - 1; ++index)
    QCOMPARE(chunkSpy.at(index).at(3).toBool(), false);

  QCOMPARE(chunkSpy.at(0).at(1).toString(), QStringLiteral("item|reel"));

  const QByteArray reel = assembleReel(chunkSpy);
  QVERIFY2(isWebM(reel), "The reel is not a WebM file");

  // Every piece but the last ends on a whole element, otherwise a browser
  // could not append it to a SourceBuffer.
  for (int index = 0; index < chunkSpy.count() - 1; ++index) {
    const QByteArray piece = QByteArray::fromBase64(chunkSpy.at(index).at(2).toString().toLatin1());
    QCOMPARE(PreviewReelWorker::completeElementBytes(piece), piece.size());
  }

  QCOMPARE(PreviewReelWorker::completeElementBytes(reel), reel.size());
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testVeryHeavySourcesGetAShorterReel()
{
  const PreviewReelWorker::Shape heavier = PreviewReelWorker::heavierShape();
  QCOMPARE(heavier.clipMs, 2000LL);
  QCOMPARE(heavier.maxClips, 3);

  // A 4K remux costs about half a second per clip before anything is encoded,
  // so it gets the fewest moments.
  QCOMPARE(PreviewReelWorker::shapeFor(2160, 0).maxClips, heavier.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(0, 40000000).maxClips, heavier.maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(2160, 80000000).maxClips, heavier.maxClips);

  // Just below the thresholds the heavier-by-one shape still applies.
  QCOMPARE(PreviewReelWorker::shapeFor(2159, 39999999).maxClips,
           PreviewReelWorker::heavyShape().maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(1080, 26000000).maxClips,
           PreviewReelWorker::heavyShape().maxClips);
  QCOMPARE(PreviewReelWorker::shapeFor(1080, 8000000).maxClips,
           PreviewReelWorker::normalShape().maxClips);

  // The reel still fits in its six seconds.
  QCOMPARE(heavier.clipMs * heavier.maxClips, 6000LL);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testPosterIsAFrameOfTheItem()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelWorker worker(false, QString(), QString());
  QSignalSpy posterSpy(&worker, &PreviewReelWorker::posterReady);

  worker.setLatestRequest(1);
  worker.poster(1, QStringLiteral("item|picture"), media, 1000);

  QCOMPARE(posterSpy.count(), 1);
  QCOMPARE(posterSpy.at(0).at(1).toString(), QStringLiteral("item|picture"));

  const QByteArray image = QByteArray::fromBase64(posterSpy.at(0).at(2).toString().toLatin1());
  QVERIFY2(image.startsWith(QByteArrayLiteral("\xFF\xD8")), "The picture is not a JPEG");
  QVERIFY2(image.endsWith(QByteArrayLiteral("\xFF\xD9")), "The JPEG is not complete");
  QVERIFY2(image.size() > 500, "The picture came out empty");

  // A request that has been superseded is not answered at all.
  PreviewReelWorker other(false, QString(), QString());
  QSignalSpy otherSpy(&other, &PreviewReelWorker::posterReady);
  other.setLatestRequest(7);
  other.poster(6, QStringLiteral("item|stale"), media, 1000);
  QCOMPARE(otherSpy.count(), 0);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testChunksEndOnElementBoundaries()
{
  // An EBML header, a Segment whose length is left open (as a streamed WebM
  // writes it) and two clusters, one of them still being written.
  const QByteArray header = QByteArray::fromHex("1a45dfa382aabb");
  const QByteArray segment = QByteArray::fromHex("18538067ff");
  const QByteArray cluster = QByteArray::fromHex("1f43b6758401020304");
  const QByteArray cut = cluster.left(cluster.size() - 2);

  QCOMPARE(PreviewReelWorker::completeElementBytes(header), header.size());
  QCOMPARE(PreviewReelWorker::completeElementBytes(header + segment),
           header.size() + segment.size());
  QCOMPARE(PreviewReelWorker::completeElementBytes(header + segment + cluster),
           header.size() + segment.size() + cluster.size());

  // A half written element stays out of the answer.
  QCOMPARE(PreviewReelWorker::completeElementBytes(header + segment + cluster + cut),
           header.size() + segment.size() + cluster.size());

  // Nothing at all, and a single byte, are not element boundaries.
  QCOMPARE(PreviewReelWorker::completeElementBytes({}), 0);
  QCOMPARE(PreviewReelWorker::completeElementBytes(header + QByteArray("\x1f")), header.size());
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testComponentDeliversReel()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelComponent& component = PreviewReelComponent::Get();
  QVERIFY(component.componentInitialize());

  QSignalSpy chunkSpy(&component, &PreviewReelComponent::reelChunk);
  QSignalSpy failedSpy(&component, &PreviewReelComponent::reelFailed);

  component.requestReel(QStringLiteral("component|reel"), media, 0, {}, 0, 0, 0);

  QTRY_VERIFY_WITH_TIMEOUT(!chunkSpy.isEmpty() || failedSpy.count() > 0, 60000);
  QCOMPARE(failedSpy.count(), 0);

  QTRY_VERIFY_WITH_TIMEOUT(chunkSpy.last().at(2).toBool(), 60000);
  QCOMPARE(chunkSpy.at(0).at(0).toString(), QStringLiteral("component|reel"));

  // The spy stores the arguments as they came, without the cache key column
  // assembleReel expects, so the reel is put together here.
  QByteArray reel;
  for (const QList<QVariant>& args : chunkSpy) {
    reel.append(QByteArray::fromBase64(args.at(1).toString().toLatin1()));
    if (args.at(2).toBool())
      break;
  }

  QVERIFY2(isWebM(reel), "The reel is not a WebM file");
}

void TestPreviewReel::testComponentDeliversPoster()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelComponent& component = PreviewReelComponent::Get();
  QVERIFY(component.componentInitialize());

  QSignalSpy posterSpy(&component, &PreviewReelComponent::reelPoster);

  // The worker places the picture where the reel starts, so it needs the item's
  // duration; without one nothing is drawn.
  component.requestPoster(QStringLiteral("component|no-duration"), media, 0, {}, 0, 0);
  QTest::qWait(300);
  QCOMPARE(posterSpy.count(), 0);

  component.requestPoster(QStringLiteral("component|poster"), media, 4000, {}, 0, 0);
  QTRY_VERIFY_WITH_TIMEOUT(posterSpy.count() > 0, 30000);
  QCOMPARE(posterSpy.at(0).at(0).toString(), QStringLiteral("component|poster"));

  const QByteArray image = QByteArray::fromBase64(posterSpy.at(0).at(1).toString().toLatin1());
  QVERIFY2(image.startsWith(QByteArrayLiteral("\xFF\xD8")), "The picture is not a JPEG");
}

void TestPreviewReel::testCapKeepsTheLeadingClips()
{
  const qint64 duration = 40 * 60 * 1000;

  const QVector<PreviewReelWorker::Clip> full = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape());
  const QVector<PreviewReelWorker::Clip> capped = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape(), 2);

  // A capped call has to answer with the clips the uncapped one starts with.
  QCOMPARE(capped.size(), 2);
  QCOMPARE(capped.at(0).startMs, full.at(0).startMs);
  QCOMPARE(capped.at(1).startMs, full.at(1).startMs);
  QCOMPARE(capped.at(1).lengthMs, full.at(1).lengthMs);

  // A cap larger than the reel is not a problem.
  QCOMPARE(PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape(), 99).size(), full.size());
}

void TestPreviewReel::testUsesTheMetadataTheClientAlreadyHas()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelWorker worker(false, QString(), QString());
  QSignalSpy chunkSpy(&worker, &PreviewReelWorker::chunk);
  QSignalSpy failedSpy(&worker, &PreviewReelWorker::failed);

  // The web client already read the item; the worker must not need the stream
  // to cut the reel from the ranges that duration and chapters produce.
  worker.setLatestRequest(1);
  worker.generate(1, QStringLiteral("item|known"), media, 4000, {}, 0, 0, 0);

  QCOMPARE(failedSpy.count(), 0);
  QVERIFY2(chunkSpy.count() > 0, "The reel was never handed over");
  QCOMPARE(chunkSpy.last().at(3).toBool(), true);
  QVERIFY2(isWebM(assembleReel(chunkSpy)), "The reel is not a WebM file");

  // A duration the client got wrong cannot produce a reel.
  worker.setLatestRequest(2);
  worker.generate(2, QStringLiteral("item|short"), media, 1000, {}, 0, 0, 0);
  QCOMPARE(failedSpy.count(), 1);
  QCOMPARE(failedSpy.at(0).at(0).toULongLong(), 2ULL);
}

QTEST_GUILESS_MAIN(TestPreviewReel)
#include "test_previewreel.moc"
