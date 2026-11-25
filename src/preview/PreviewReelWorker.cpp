#include "PreviewReelWorker.h"

#include <QDebug>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QTemporaryDir>
#include <QUrl>

#include <algorithm>

#include <mpv/client.h>

namespace {
/// Length of the leading marker of an EBML variable size integer, or 0 when the
/// first byte has none. Ids are at most 4 bytes, sizes at most 8.
int vintLength(uchar first, int maxLength)
{
  for (int length = 1; length <= maxLength; ++length) {
    if (first & (0x80 >> (length - 1)))
      return length;
  }

  return 0;
}

// At or above these a seek reads and decodes several times what it does on a
// normal stream; the same thresholds the seek bar previews use.
constexpr qint64 kHeavyHeight = 1440;
constexpr qint64 kHeavyBitrate = 25000000;
// Beyond this a seek decodes so much of the source that every extra clip shows.
constexpr qint64 kHeavierHeight = 2160;
constexpr qint64 kHeavierBitrate = 40000000;

// The reel is a few hundred pixels wide, so the source is downscaled before it
// reaches the encoder. "area" is a box filter: the cheapest sensible downscale,
// and it does not alias on the detail a 4K frame loses.
//
// The pixel format and the range are not cosmetic: the browser's media stack
// rejects the reel otherwise, and the hover preview then fails on exactly the
// items whose stream is unusual.
//
// - A 10-bit source would reach libvpx as 10-bit and produce VP9 profile 2,
//   which the decoder does not take; it needs 8-bit.
// - A full-range source (yuvj420p, which is what most web-derived files and
//   many encoders produce) would tag the reel as full range, and the decoder
//   refuses that outright: "PIPELINE_ERROR_DECODE". Converting to limited range
//   is also the correct way to show such a source.
const char* kScaleFilter =
  "lavfi=[scale='min(iw,480)':-2:flags=area:out_range=tv,format=yuv420p]";

// A whole reel on a machine that is also decoding 4K needs room; these timeouts
// only exist so a stalled stream cannot keep the worker forever.
constexpr int kProbeTimeoutMs = 20000;
constexpr int kEncodeTimeoutMs = 45000;

const QByteArray kEbmlMagic = QByteArrayLiteral("\x1A\x45\xDF\xA3");
const QByteArray kJpegMagic = QByteArrayLiteral("\xFF\xD8");

// A poster that has not arrived by then would only be a flash before the reel,
// so it gives up and leaves the loading bar to do its job.
constexpr int kPosterTimeoutMs = 8000;

QString mpvErrorString(int error)
{
  const char* str = mpv_error_string(error);
  return str ? QString::fromUtf8(str) : QString::number(error);
}

QString seconds(qint64 milliseconds)
{
  return QString::number(milliseconds / 1000.0, 'f', 3);
}

// The last error mpv logged, which is far more specific than the error code of
// an end-file event (a missing encoder and a dead stream both end that way).
QString lastLogMessage(const QString& log)
{
  return log.trimmed();
}
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::Shape PreviewReelWorker::normalShape()
{
  // Nine seconds, with every moment long enough to read as motion instead of
  // as a still image.
  return Shape{ 1500, 6 };
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::Shape PreviewReelWorker::heavyShape()
{
  // Eight seconds in half the seeks: on a 4K or high bitrate source a clip is
  // several times as expensive, and fewer of them is the only lever that costs
  // little quality.
  return Shape{ 2000, 4 };
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::Shape PreviewReelWorker::heavierShape()
{
  // Six seconds in three seeks: on a 4K remux one clip costs about half a
  // second before it reaches the encoder, and a fourth moment is not worth that
  // wait when the preview is only watched for a moment anyway.
  return Shape{ 2000, 3 };
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::Shape PreviewReelWorker::shapeFor(qint64 height, qint64 bitrate)
{
  if (height >= kHeavierHeight || bitrate >= kHeavierBitrate)
    return heavierShape();

  if (height >= kHeavyHeight || bitrate >= kHeavyBitrate)
    return heavyShape();

  return normalShape();
}

///////////////////////////////////////////////////////////////////////////////////////////////////
qsizetype PreviewReelWorker::completeElementBytes(const QByteArray& data)
{
  const auto* bytes = reinterpret_cast<const uchar*>(data.constData());
  qsizetype offset = 0;
  bool insideSegment = false;

  while (offset < data.size()) {
    const int idLength = vintLength(bytes[offset], 4);
    if (!idLength || offset + idLength >= data.size())
      break;

    const qsizetype sizeOffset = offset + idLength;
    const int sizeLength = vintLength(bytes[sizeOffset], 8);
    if (!sizeLength || sizeOffset + sizeLength > data.size())
      break;

    quint64 size = bytes[sizeOffset] & (0xFF >> sizeLength);
    for (int index = 1; index < sizeLength; ++index)
      size = (size << 8) | bytes[sizeOffset + index];

    const qsizetype bodyStart = sizeOffset + sizeLength;

    // Only a Segment written for streaming leaves its size open, and its
    // children carry their own sizes.
    if (size == ((quint64(1) << (7 * sizeLength)) - 1)) {
      if (insideSegment)
        break;
      insideSegment = true;
      offset = bodyStart;
      continue;
    }

    const qsizetype end = bodyStart + static_cast<qsizetype>(size);
    if (end > data.size())
      break;

    offset = end;
  }

  return offset;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
QVector<PreviewReelWorker::Clip> PreviewReelWorker::pickClips(qint64 durationMs,
                                                              const QVector<qint64>& chapterStartsMs,
                                                              const Shape& shape, int limit)
{
  QVector<Clip> clips;

  // Below two clips there is nothing to cut together.
  if (durationMs < 2 * shape.clipMs)
    return clips;

  // Studio logos open most films and credits close them. A twentieth of the
  // item is enough to skip them without throwing away a short video's content.
  const qint64 margin = qMin<qint64>(5000, durationMs / 20);
  const qint64 lowest = margin;
  const qint64 highest = qMax(lowest, durationMs - margin - shape.clipMs);
  const qint64 span = highest - lowest;

  QVector<qint64> starts = chapterStartsMs;
  std::sort(starts.begin(), starts.end());

  // A chapter ends where the next one begins; the last one ends with the item.
  QVector<QPair<qint64, qint64>> chapters;
  for (qint64 start : starts) {
    if (start < 0 || start >= durationMs)
      continue;
    if (!chapters.isEmpty())
      chapters.last().second = start;
    chapters.append(qMakePair(start, durationMs));
  }

  QVector<qint64> anchors;
  if (chapters.size() >= 3) {
    for (const auto& chapter : chapters)
      anchors.append((chapter.first + chapter.second) / 2 - shape.clipMs / 2);
  } else {
    const int count = qMax(1, qMin<int>(shape.maxClips, static_cast<int>(span / shape.clipMs)));
    for (int index = 0; index < count; ++index)
      anchors.append(lowest + span * (2 * index + 1) / (2 * count));
  }

  // An item can have dozens of chapters. Take an even sample of them, so the
  // reel still covers the whole item instead of its first half.
  QVector<qint64> chosen;
  if (anchors.size() > shape.maxClips) {
    for (int index = 0; index < shape.maxClips; ++index)
      chosen.append(anchors.at(static_cast<int>(qint64(index) * anchors.size() / shape.maxClips)));
  } else {
    chosen = anchors;
  }

  for (qint64 anchor : chosen) {
    const qint64 start = qBound(lowest, anchor, highest);

    // Two chapters of a short item can sit closer together than one clip, and
    // showing the same range twice does not make a highlight.
    if (!clips.isEmpty() && start < clips.last().startMs + shape.clipMs)
      continue;

    clips.append(Clip{ start, shape.clipMs });
  }

  if (limit > 0 && clips.size() > limit)
    clips.resize(limit);

  return clips;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::PreviewReelWorker(bool ignoreSslErrors, const QString& caFile,
                                     const QString& userAgent, bool logTimings, QObject* parent)
  : QObject(parent)
  , m_ignoreSslErrors(ignoreSslErrors)
  , m_caFile(caFile)
  , m_userAgent(userAgent)
  , m_logTimings(logTimings)
{
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelWorker::~PreviewReelWorker() = default;

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::setLatestRequest(quint64 id)
{
  m_latestId.store(id);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::requestShutdown()
{
  m_shutdown.store(true);
  m_latestId.store(0);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::shutdown()
{
  requestShutdown();
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool PreviewReelWorker::isCancelled(quint64 id) const
{
  return m_shutdown.load() || id != m_latestId.load();
}

///////////////////////////////////////////////////////////////////////////////////////////////////
QString PreviewReelWorker::normalizeUrl(const QString& url)
{
  // mpv expects URLs to be percent-encoded, but plain local paths should be
  // passed through untouched.
  if (url.startsWith(QLatin1String("http://"), Qt::CaseInsensitive) ||
      url.startsWith(QLatin1String("https://"), Qt::CaseInsensitive)) {
    return QUrl(url).toString(QUrl::FullyEncoded);
  }

  return url;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::applyNetworkOptions(mpv_handle* mpv) const
{
  mpv_set_option_string(mpv, "user-agent", m_userAgent.toUtf8().constData());
  mpv_set_option_string(mpv, "network-timeout", "15");

  if (m_ignoreSslErrors) {
    mpv_set_option_string(mpv, "tls-ca-file", "");
    mpv_set_option_string(mpv, "tls-verify", "no");
  } else if (!m_caFile.isEmpty()) {
    mpv_set_option_string(mpv, "tls-ca-file", m_caFile.toUtf8().constData());
    mpv_set_option_string(mpv, "tls-verify", "yes");
  } else {
    mpv_set_option_string(mpv, "tls-verify", "yes");
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
mpv_handle* PreviewReelWorker::createPlayer(QString& error)
{
  mpv_handle* mpv = mpv_create();
  if (!mpv) {
    error = tr("Could not create a preview player");
    return nullptr;
  }

  mpv_set_option_string(mpv, "config", "no");
  mpv_set_option_string(mpv, "audio", "no");
  mpv_set_option_string(mpv, "force-window", "no");
  mpv_set_option_string(mpv, "osc", "no");
  mpv_set_option_string(mpv, "osd-level", "0");
  mpv_set_option_string(mpv, "input-default-bindings", "no");
  mpv_set_option_string(mpv, "input-vo-keyboard", "no");
  mpv_set_option_string(mpv, "sub-auto", "no");
  mpv_set_option_string(mpv, "demuxer-mkv-probe-start-time", "no");
  // Every clip is a seek, and a seek reads the file from the previous keyframe
  // on. With the cache enabled mpv read far past the end of each clip, which
  // pulled gigabytes off the server for a 4K reel; this keeps it to the clips.
  mpv_set_option_string(mpv, "cache", "no");
  mpv_set_option_string(mpv, "demuxer-readahead-secs", "1");
  mpv_set_option_string(mpv, "demuxer-max-bytes", "16MiB");
  mpv_set_option_string(mpv, "msg-level", "all=error");
  applyNetworkOptions(mpv);

  return mpv;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool PreviewReelWorker::readMediaInfo(quint64 id, const QString& url, MediaInfo& info,
                                      QString& error)
{
  mpv_handle* mpv = createPlayer(error);
  if (!mpv)
    return false;

  mpv_set_option_string(mpv, "vo", "null");
  mpv_set_option_string(mpv, "pause", "yes");

  int rc = mpv_initialize(mpv);
  if (rc < 0) {
    error = tr("Could not initialize the preview player: %1").arg(mpvErrorString(rc));
    mpv_terminate_destroy(mpv);
    return false;
  }

  mpv_request_log_messages(mpv, "error");

  const QByteArray urlBytes = normalizeUrl(url).toUtf8();
  const QByteArray options = QByteArrayLiteral("aid=no,sid=no,secondary-sid=no");
  const char* args[] = { "loadfile", urlBytes.constData(), "replace", "-1", options.constData(),
                         nullptr };

  rc = mpv_command(mpv, args);
  if (rc < 0) {
    error = tr("Could not open the video for the highlight preview: %1").arg(mpvErrorString(rc));
    mpv_terminate_destroy(mpv);
    return false;
  }

  QElapsedTimer timer;
  timer.start();

  bool loaded = false;
  QString lastLog;

  while (timer.elapsed() < kProbeTimeoutMs) {
    if (isCancelled(id)) {
      error = tr("The highlight preview was cancelled");
      mpv_terminate_destroy(mpv);
      return false;
    }

    mpv_event* event = mpv_wait_event(mpv, 0.1);
    if (!event || event->event_id == MPV_EVENT_NONE)
      continue;

    if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
      const auto* message = static_cast<const mpv_event_log_message*>(event->data);
      if (message && message->text)
        lastLog = QString::fromUtf8(message->text);
      continue;
    }

    if (event->event_id == MPV_EVENT_FILE_LOADED) {
      loaded = true;
      break;
    }

    if (event->event_id == MPV_EVENT_END_FILE) {
      const auto* endFile = static_cast<const mpv_event_end_file*>(event->data);
      error = lastLogMessage(lastLog);
      if (error.isEmpty()) {
        error = tr("Could not open the video for the highlight preview: %1")
                  .arg(endFile ? mpvErrorString(endFile->error) : tr("unknown error"));
      }
      mpv_terminate_destroy(mpv);
      return false;
    }
  }

  if (!loaded) {
    error = tr("Timed out opening the video for the highlight preview");
    mpv_terminate_destroy(mpv);
    return false;
  }

  double duration = 0;
  if (mpv_get_property(mpv, "duration", MPV_FORMAT_DOUBLE, &duration) >= 0 && duration > 0)
    info.durationMs = static_cast<qint64>(duration * 1000);

  mpv_node chapters;
  if (mpv_get_property(mpv, "chapter-list", MPV_FORMAT_NODE, &chapters) >= 0) {
    if (chapters.format == MPV_FORMAT_NODE_ARRAY) {
      for (int index = 0; index < chapters.u.list->num; ++index) {
        const mpv_node& chapter = chapters.u.list->values[index];
        if (chapter.format != MPV_FORMAT_NODE_MAP)
          continue;

        for (int field = 0; field < chapter.u.list->num; ++field) {
          const char* key = chapter.u.list->keys[field];
          const mpv_node& value = chapter.u.list->values[field];
          if (key && qstrcmp(key, "time") == 0 && value.format == MPV_FORMAT_DOUBLE)
            info.chapterStartsMs.append(static_cast<qint64>(value.u.double_ * 1000));
        }
      }
    }
    mpv_free_node_contents(&chapters);
  }

  mpv_terminate_destroy(mpv);

  if (m_logTimings) {
    qDebug() << "Highlight preview: read" << info.durationMs << "ms of media and"
             << info.chapterStartsMs.size() << "chapters in" << timer.elapsed() << "ms";
  }

  return true;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::generate(quint64 id, const QString& cacheKey, const QString& url,
                                 qint64 durationMs, const QVariantList& chapterStartsMs,
                                 int maxClips, qint64 height, qint64 bitrate)
{
  if (isCancelled(id))
    return;

  QElapsedTimer request;
  request.start();
  QString error;

  MediaInfo info;
  if (durationMs > 0) {
    // The web client already read the item: opening the stream again just to
    // learn what it is telling us would only add a round trip.
    info.durationMs = durationMs;
    for (const QVariant& value : chapterStartsMs) {
      bool ok = false;
      const qint64 start = value.toLongLong(&ok);
      if (ok)
        info.chapterStartsMs.append(start);
    }
  } else if (!readMediaInfo(id, url, info, error)) {
    if (!isCancelled(id))
      emit failed(id, cacheKey, error);
    return;
  }

  const Shape shape = shapeFor(height, bitrate);
  const QVector<Clip> clips = pickClips(info.durationMs, info.chapterStartsMs, shape, maxClips);
  if (clips.isEmpty()) {
    emit failed(id, cacheKey, tr("The video is too short for a highlight preview"));
    return;
  }

  if (!encode(id, cacheKey, url, clips, error)) {
    // A newer hover superseded this one; its result would be thrown away anyway.
    if (isCancelled(id))
      return;

    emit failed(id, cacheKey, error.isEmpty() ? tr("Could not build the highlight preview") : error);
    return;
  }

  if (m_logTimings)
    qDebug() << "Highlight preview: request took" << request.elapsed() << "ms in total";
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool PreviewReelWorker::grabPoster(quint64 id, const QString& url, qint64 atMs, QByteArray& image,
                                   QString& error)
{
  QTemporaryDir dir;
  if (!dir.isValid()) {
    error = tr("Could not create a directory for the preview picture");
    return false;
  }

  mpv_handle* mpv = createPlayer(error);
  if (!mpv)
    return false;

  // One frame, written straight out as a JPEG: mpv's image output is the
  // cheapest way to get a picture without an encoder or a muxer in the way.
  mpv_set_option_string(mpv, "vo", "image");
  mpv_set_option_string(mpv, "vo-image-outdir", dir.path().toUtf8().constData());
  mpv_set_option_string(mpv, "vo-image-format", "jpg");
  mpv_set_option_string(mpv, "vo-image-options", "quality=82");
  mpv_set_option_string(mpv, "frames", "1");
  mpv_set_option_string(mpv, "untimed", "yes");
  mpv_set_option_string(mpv, "hr-seek", "yes");
  mpv_set_option_string(mpv, "vf", kScaleFilter);

  int rc = mpv_initialize(mpv);
  if (rc < 0) {
    error = tr("Could not initialize the preview player: %1").arg(mpvErrorString(rc));
    mpv_terminate_destroy(mpv);
    return false;
  }

  mpv_request_log_messages(mpv, "error");

  const QByteArray urlBytes = normalizeUrl(url).toUtf8();
  const QByteArray options = QStringLiteral("start=%1,aid=no,sid=no,secondary-sid=no")
                               .arg(seconds(atMs))
                               .toUtf8();
  const char* args[] = { "loadfile", urlBytes.constData(), "replace", "-1", options.constData(),
                         nullptr };

  rc = mpv_command(mpv, args);
  if (rc < 0) {
    error = tr("Could not open the video for the preview picture: %1").arg(mpvErrorString(rc));
    mpv_terminate_destroy(mpv);
    return false;
  }

  QElapsedTimer timer;
  timer.start();

  int loaded = 0;
  QString lastLog;

  while (timer.elapsed() < kPosterTimeoutMs) {
    if (isCancelled(id)) {
      error = tr("The preview picture was cancelled");
      mpv_terminate_destroy(mpv);
      return false;
    }

    mpv_event* event = mpv_wait_event(mpv, 0.05);

    switch (event ? event->event_id : MPV_EVENT_NONE) {
    case MPV_EVENT_FILE_LOADED:
      ++loaded;
      break;

    case MPV_EVENT_END_FILE: {
      const auto* endFile = static_cast<const mpv_event_end_file*>(event->data);
      // The frame is out of the stream, which ends the playback on purpose.
      if (endFile && endFile->reason == MPV_END_FILE_REASON_ERROR) {
        error = lastLog.trimmed().isEmpty()
                  ? tr("Could not read the video for the preview picture: %1")
                      .arg(mpvErrorString(endFile->error))
                  : lastLog.trimmed();
        mpv_terminate_destroy(mpv);
        return false;
      }
      break;
    }

    case MPV_EVENT_IDLE:
      if (loaded > 0)
        goto done;
      break;

    case MPV_EVENT_LOG_MESSAGE: {
      const auto* message = static_cast<const mpv_event_log_message*>(event->data);
      if (message && message->text)
        lastLog = QString::fromUtf8(message->text);
      break;
    }

    default:
      break;
    }
  }

done:
  mpv_terminate_destroy(mpv);

  const QStringList files = QDir(dir.path()).entryList(QDir::Files, QDir::Name);
  if (files.isEmpty()) {
    error = tr("The preview picture came out empty");
    return false;
  }

  QFile file(dir.filePath(files.first()));
  if (!file.open(QIODevice::ReadOnly)) {
    error = tr("The preview picture was not written");
    return false;
  }

  image = file.readAll();
  if (!image.startsWith(kJpegMagic)) {
    error = tr("The preview picture came out empty");
    return false;
  }

  return true;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelWorker::poster(quint64 id, const QString& cacheKey, const QString& url, qint64 atMs)
{
  if (atMs < 0 || isCancelled(id))
    return;

  QElapsedTimer timer;
  timer.start();

  QString error;
  QByteArray image;
  if (!grabPoster(id, url, atMs, image, error)) {
    // The reel is on its way regardless; a missing picture is not an error the
    // client has to handle.
    if (m_logTimings)
      qDebug() << "Highlight preview: no poster for" << cacheKey << error;
    return;
  }

  if (isCancelled(id))
    return;

  if (m_logTimings)
    qDebug() << "Highlight preview: poster for" << cacheKey << "in" << timer.elapsed() << "ms";

  emit posterReady(id, cacheKey, QString::fromLatin1(image.toBase64()));
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool PreviewReelWorker::encode(quint64 id, const QString& cacheKey, const QString& url,
                               const QVector<Clip>& clips, QString& error)
{
  QTemporaryDir dir;
  if (!dir.isValid()) {
    error = tr("Could not create a directory for the highlight preview");
    return false;
  }

  const QString output = dir.filePath(QStringLiteral("reel.webm"));

  mpv_handle* mpv = createPlayer(error);
  if (!mpv)
    return false;

  // Give mpv an output file and it encodes the playlist below into it instead
  // of displaying it.
  mpv_set_option_string(mpv, "o", output.toUtf8().constData());
  mpv_set_option_string(mpv, "of", "webm");
  // Streaming mode: the muxer writes a Segment of unknown length and flushes
  // every packet instead of holding the whole reel back in a 256KB buffer until
  // the file is closed. That is what makes the opening clips playable while the
  // rest is still being encoded.
  mpv_set_option_string(mpv, "ofopts", "live=1,flush_packets=1");
  // VP9 in WebM is the one codec the browser is guaranteed to decode (the
  // proprietary ones are not part of Qt WebEngine's ffmpeg). Every common mpv
  // build includes libvpx; a build without it fails with the encoder's error.
  mpv_set_option_string(mpv, "ovc", "libvpx-vp9");
  // The reel is a few hundred pixels wide and only has to look alive while the
  // pointer rests on a card, so the encoder takes its fastest settings.
  mpv_set_option_string(mpv, "ovcopts", "deadline=realtime,cpu-used=8,crf=33");
  // Encode as fast as the machine allows instead of in real time.
  mpv_set_option_string(mpv, "untimed", "yes");
  mpv_set_option_string(mpv, "hr-seek", "yes");
  mpv_set_option_string(mpv, "vf", kScaleFilter);

  int rc = mpv_initialize(mpv);
  if (rc < 0) {
    error = tr("Could not initialize the preview player: %1").arg(mpvErrorString(rc));
    mpv_terminate_destroy(mpv);
    return false;
  }

  mpv_request_log_messages(mpv, "error");

  // The ranges become playlist entries. The first one replaces the (empty)
  // playlist, the rest are appended before it can finish playing.
  const QByteArray urlBytes = normalizeUrl(url).toUtf8();

  for (int index = 0; index < clips.size(); ++index) {
    const Clip& clip = clips.at(index);
    const QByteArray options =
      QStringLiteral("start=%1,end=%2,aid=no,sid=no,secondary-sid=no")
        .arg(seconds(clip.startMs), seconds(clip.startMs + clip.lengthMs))
        .toUtf8();

    const char* args[] = { "loadfile",
                           urlBytes.constData(),
                           index == 0 ? "replace" : "append",
                           "-1",
                           options.constData(),
                           nullptr };

    rc = mpv_command(mpv, args);
    if (rc < 0) {
      error = tr("Could not queue the video for the highlight preview: %1").arg(mpvErrorString(rc));
      mpv_terminate_destroy(mpv);
      return false;
    }
  }

  // The muxer creates the file, so it cannot be opened before the first clip
  // has been encoded.
  QFile file(output);

  // Bytes the muxer has written but which are not a complete element yet, and
  // how far into the file they have been read.
  QByteArray pending;
  qint64 readOffset = 0;
  qint64 sentBytes = 0;
  QByteArray firstChunk;

  auto readNewBytes = [&]() {
    if (!file.isOpen() && !file.open(QIODevice::ReadOnly))
      return;

    file.seek(readOffset);
    const QByteArray more = file.readAll();
    if (more.isEmpty())
      return;

    readOffset += more.size();
    pending.append(more);
  };

  // Hands over everything that forms complete elements. The browser can only
  // take whole ones, so a half written cluster waits for the next round. The
  // last call always answers, even with nothing left to say.
  auto sendComplete = [&](bool last) {
    const qsizetype complete = completeElementBytes(pending);
    if (complete <= 0 && !last)
      return;

    const QByteArray data = pending.left(complete);
    pending.remove(0, complete);

    if (firstChunk.isEmpty() && !data.isEmpty())
      firstChunk = data;

    sentBytes += data.size();
    emit chunk(id, cacheKey, QString::fromLatin1(data.toBase64()), last);
  };

  QElapsedTimer timer;
  timer.start();

  int finished = 0;
  int loaded = 0;
  bool done = false;
  QString lastLog;

  while (!done && timer.elapsed() < kEncodeTimeoutMs) {
    if (isCancelled(id)) {
      error = tr("The highlight preview was cancelled");
      mpv_terminate_destroy(mpv);
      return false;
    }

    // A short timeout keeps the chunks flowing: each round hands over whatever
    // the muxer has finished writing since the last one.
    mpv_event* event = mpv_wait_event(mpv, 0.03);

    switch (event ? event->event_id : MPV_EVENT_NONE) {
    case MPV_EVENT_FILE_LOADED:
      ++loaded;
      break;

    case MPV_EVENT_END_FILE: {
      const auto* endFile = static_cast<const mpv_event_end_file*>(event->data);
      if (endFile && endFile->reason == MPV_END_FILE_REASON_ERROR) {
        error = lastLogMessage(lastLog);
        if (error.isEmpty()) {
          error = tr("Could not read the video for the highlight preview: %1")
                    .arg(mpvErrorString(endFile->error));
        }
        mpv_terminate_destroy(mpv);
        return false;
      }

      if (++finished >= clips.size())
        done = true;
      break;
    }

    case MPV_EVENT_IDLE:
      // libmpv reports idle once at startup; only the end of the playlist is
      // interesting here.
      if (loaded > 0)
        done = true;
      break;

    case MPV_EVENT_LOG_MESSAGE: {
      const auto* message = static_cast<const mpv_event_log_message*>(event->data);
      if (message && message->text)
        lastLog = QString::fromUtf8(message->text);
      break;
    }

    default:
      break;
    }

    readNewBytes();
    sendComplete(false);
  }

  // This also flushes the muxer.
  mpv_terminate_destroy(mpv);
  file.close();

  if (!done) {
    error = tr("Timed out building the highlight preview");
    return false;
  }

  readNewBytes();

  // A tail that is still incomplete can only be a cut off final cluster, which
  // the browser would reject: it is dropped rather than appended.
  pending.truncate(qMin(completeElementBytes(pending), pending.size()));
  sendComplete(true);

  if (!firstChunk.startsWith(kEbmlMagic) || sentBytes < 1024) {
    error = tr("The highlight preview came out empty");
    return false;
  }

  if (m_logTimings) {
    qDebug() << "Highlight preview:" << clips.size() << "clips," << sentBytes << "bytes in"
             << timer.elapsed() << "ms";
  }

  return true;
}
