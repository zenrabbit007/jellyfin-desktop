#ifndef PREVIEWREELWORKER_H
#define PREVIEWREELWORKER_H

#include <QByteArray>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVector>

#include <atomic>

struct mpv_handle;

///////////////////////////////////////////////////////////////////////////////////////////////////
/// Builds a silent highlight reel from a video for the card hover preview.
///
/// Unlike the trickplay thumbnails, the reel is not an image: it is a short
/// WebM stream (VP9, no audio track) that the web client feeds to a <video>
/// element and loops. mpv is used for both halves of the job: one instance
/// reads the item's duration and chapters, a second one encodes the picked
/// ranges into a file in a private temporary directory.
///
/// The reel is handed over as it is being cut, one complete EBML element at a
/// time, so the browser can start playing the opening clips while the rest is
/// still being encoded.
///
/// Every range is a seek, and a seek reads the file from the previous keyframe
/// on, so a reel costs about ten trickplay hovers' worth of the source. That is
/// why the client asks for it only after the pointer has rested on a card, and
/// keeps what it got for the rest of the session.
class PreviewReelWorker : public QObject
{
  Q_OBJECT

public:
  /// A range of the source that ends up in the reel.
  struct Clip
  {
    qint64 startMs = 0;
    qint64 lengthMs = 0;
  };

  /// How long the reel is and how many moments it shows.
  ///
  /// A clip costs one seek, and a seek costs the keyframe before it, so a
  /// source that is expensive to read and decode is sampled fewer times with
  /// slightly longer clips: half the seeks for a reel that is barely shorter.
  struct Shape
  {
    qint64 clipMs = 0;
    int maxClips = 0;
  };

  /// Six clips of 1.5s, a nine second reel.
  static Shape normalShape();

  /// Four clips of 2s, an eight second reel, for sources whose bitrate or
  /// resolution makes every seek several times as expensive.
  static Shape heavyShape();

  /// Three clips of 2s, a six second reel, for a seek that costs so much that
  /// the extra moments would not pay for themselves.
  static Shape heavierShape();

  /// Picks the shape for a video stream; height or bitrate of 0 means unknown,
  /// which is treated as the normal case.
  static Shape shapeFor(qint64 height, qint64 bitrate);

  explicit PreviewReelWorker(bool ignoreSslErrors, const QString& caFile, const QString& userAgent,
                             bool logTimings = false, QObject* parent = nullptr);
  ~PreviewReelWorker() override;

  /// Picks the ranges worth showing.
  ///
  /// Chapters, when the item has them, are the closest thing to a curated
  /// highlight: the clip is placed on the middle of each chapter, which lands
  /// on the content of a scene instead of its fade-in. Otherwise the ranges are
  /// spread evenly over the item, leaving out its very beginning and end.
  ///
  /// limit > 0 caps the result at its first clips.
  static QVector<Clip> pickClips(qint64 durationMs, const QVector<qint64>& chapterStartsMs,
                                 const Shape& shape, int limit = 0);

  /// How many bytes at the start of data end on a complete top level element.
  ///
  /// A WebM file written for streaming is an EBML header, a Segment of unknown
  /// length and then its children, which the muxer appends as it goes. Cutting
  /// the growing file there is what makes a chunk safe to hand to a browser:
  /// everything before the returned offset is self-contained, everything after
  /// it is an element that is still being written.
  static qsizetype completeElementBytes(const QByteArray& data);

  // Thread-safe. Lets the worker abandon a request that is no longer relevant.
  void setLatestRequest(quint64 id);
  void requestShutdown();

public Q_SLOTS:
  /// durationMs and chapterStartsMs are what the web client already knows about
  /// the item. When the duration is missing the worker opens the stream once to
  /// read them itself, which is slower but always works.
  void generate(quint64 id, const QString& cacheKey, const QString& url, qint64 durationMs,
                const QVariantList& chapterStartsMs, int maxClips, qint64 height, qint64 bitrate);
  void shutdown();

  /// A single frame of the item, base64 encoded JPEG, to show while the reel is
  /// being cut. atMs is where the reel starts, so the picture is the one the
  /// reel opens with, and the two flow into each other instead of jumping.
  void poster(quint64 id, const QString& cacheKey, const QString& url, qint64 atMs);

Q_SIGNALS:
  /// A piece of the reel, base64 encoded WebM, in the order it has to be
  /// played. Every chunk but the last one ends on an element boundary, so the
  /// bytes received so far are a playable stream; last marks the end of the
  /// reel, after which the stream is complete.
  void chunk(quint64 id, const QString& cacheKey, const QString& data, bool last);
  void posterReady(quint64 id, const QString& cacheKey, const QString& data);
  void failed(quint64 id, const QString& cacheKey, const QString& error);

private:
  /// What the reel needs to know about the item before it can be cut.
  struct MediaInfo
  {
    qint64 durationMs = 0;
    QVector<qint64> chapterStartsMs;
  };

  bool isCancelled(quint64 id) const;
  bool readMediaInfo(quint64 id, const QString& url, MediaInfo& info, QString& error);
  bool grabPoster(quint64 id, const QString& url, qint64 atMs, QByteArray& image, QString& error);
  bool encode(quint64 id, const QString& cacheKey, const QString& url, const QVector<Clip>& clips,
              QString& error);
  mpv_handle* createPlayer(QString& error);
  void applyNetworkOptions(mpv_handle* mpv) const;
  static QString normalizeUrl(const QString& url);

  bool m_ignoreSslErrors = false;
  QString m_caFile;
  QString m_userAgent;
  bool m_logTimings = false;
  std::atomic<quint64> m_latestId{ 0 };
  std::atomic<bool> m_shutdown{ false };
};

#endif // PREVIEWREELWORKER_H
