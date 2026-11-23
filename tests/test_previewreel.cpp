#include <QtTest/QtTest>

#include <QCoreApplication>
#include <QSignalSpy>

#include <limits>

#include "../src/preview/PreviewReelComponent.h"
#include "../src/preview/PreviewReelWorker.h"

namespace {
const QByteArray kEbmlMagic = QByteArrayLiteral("\x1A\x45\xDF\xA3");

bool isWebM(const QString& base64)
{
  const QByteArray data = QByteArray::fromBase64(base64.toLatin1());
  return data.size() > 1024 && data.startsWith(kEbmlMagic);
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
  void testComponentDeliversReel();
  void testUsesTheMetadataTheClientAlreadyHas();
  void testPrefixIsTheStartOfTheFullReel();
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
  QSignalSpy readySpy(&worker, &PreviewReelWorker::ready);
  QSignalSpy failedSpy(&worker, &PreviewReelWorker::failed);

  worker.setLatestRequest(1);
  worker.generate(1, QStringLiteral("item|reel"), media, 0, {}, 0, 0, 0);

  QCOMPARE(failedSpy.count(), 0);
  QCOMPARE(readySpy.count(), 1);

  const QList<QVariant> args = readySpy.at(0);
  QCOMPARE(args.at(1).toString(), QStringLiteral("item|reel"));
  QCOMPARE(args.at(3).toInt(), 1);
  QVERIFY2(isWebM(args.at(2).toString()), "The reel is not a WebM file");
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void TestPreviewReel::testComponentDeliversReel()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelComponent& component = PreviewReelComponent::Get();
  QVERIFY(component.componentInitialize());

  QSignalSpy readySpy(&component, &PreviewReelComponent::reelReady);
  QSignalSpy failedSpy(&component, &PreviewReelComponent::reelFailed);

  component.requestReel(QStringLiteral("component|reel"), media, 0, {}, 0, 0, 0);

  QTRY_VERIFY_WITH_TIMEOUT(readySpy.count() > 0 || failedSpy.count() > 0, 60000);
  QCOMPARE(failedSpy.count(), 0);

  const QList<QVariant> args = readySpy.at(0);
  QCOMPARE(args.at(0).toString(), QStringLiteral("component|reel"));
  QCOMPARE(args.at(2).toInt(), 1);
  QVERIFY2(isWebM(args.at(1).toString()), "The reel is not a WebM file");
}

void TestPreviewReel::testPrefixIsTheStartOfTheFullReel()
{
  const qint64 duration = 40 * 60 * 1000;

  const QVector<PreviewReelWorker::Clip> full = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape());
  const QVector<PreviewReelWorker::Clip> prefix = PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape(), 2);

  // The short reel the client shows first has to be the beginning of the long
  // one, otherwise swapping the two would jump to a different moment.
  QCOMPARE(prefix.size(), 2);
  QCOMPARE(prefix.at(0).startMs, full.at(0).startMs);
  QCOMPARE(prefix.at(1).startMs, full.at(1).startMs);
  QCOMPARE(prefix.at(1).lengthMs, full.at(1).lengthMs);

  // A cap larger than the reel is not a problem.
  QCOMPARE(PreviewReelWorker::pickClips(duration, {}, PreviewReelWorker::normalShape(), 99).size(), full.size());
}

void TestPreviewReel::testUsesTheMetadataTheClientAlreadyHas()
{
  const QString media = QFINDTESTDATA("data/trickplay.mp4");
  QVERIFY2(!media.isEmpty(), "Test video not found");

  PreviewReelWorker worker(false, QString(), QString());
  QSignalSpy readySpy(&worker, &PreviewReelWorker::ready);
  QSignalSpy failedSpy(&worker, &PreviewReelWorker::failed);

  // The web client already read the item; the worker must not need the stream
  // to cut the reel from the ranges that duration and chapters produce.
  worker.setLatestRequest(1);
  worker.generate(1, QStringLiteral("item|known"), media, 4000, {}, 0, 0, 0);

  QCOMPARE(failedSpy.count(), 0);
  QCOMPARE(readySpy.count(), 1);
  QCOMPARE(readySpy.at(0).at(3).toInt(), 1);
  QVERIFY2(isWebM(readySpy.at(0).at(2).toString()), "The reel is not a WebM file");

  // A duration the client got wrong cannot produce a reel.
  worker.setLatestRequest(2);
  worker.generate(2, QStringLiteral("item|short"), media, 1000, {}, 0, 0, 0);
  QCOMPARE(failedSpy.count(), 1);
  QCOMPARE(failedSpy.at(0).at(0).toULongLong(), 2ULL);
}

QTEST_GUILESS_MAIN(TestPreviewReel)
#include "test_previewreel.moc"
