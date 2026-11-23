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
/// WebM file (VP9, no audio track) that the web client plays in a <video>
/// element and loops. mpv is used for both halves of the job: one instance
/// reads the item's duration and chapters, a second one encodes the picked
/// ranges into a file in a private temporary directory.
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
  /// limit > 0 caps the result at its first clips, which is what the client
  /// asks for to get something on screen while the rest is still being cut.
  /// The prefix is the same clips the uncapped call starts with.
  static QVector<Clip> pickClips(qint64 durationMs, const QVector<qint64>& chapterStartsMs,
                                 int limit = 0);

  static qint64 clipLengthMs();
  static int maxClips();

  // Thread-safe. Lets the worker abandon a request that is no longer relevant.
  void setLatestRequest(quint64 id);
  void requestShutdown();

public Q_SLOTS:
  /// durationMs and chapterStartsMs are what the web client already knows about
  /// the item. When the duration is missing the worker opens the stream once to
  /// read them itself, which is slower but always works.
  void generate(quint64 id, const QString& cacheKey, const QString& url, qint64 durationMs,
                const QVariantList& chapterStartsMs, int maxClips);
  void shutdown();

Q_SIGNALS:
  /// data is the reel, base64 encoded WebM. clipCount tells a full reel from
  /// the shortened one a very short item produces.
  void ready(quint64 id, const QString& cacheKey, const QString& data, int clipCount);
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
  QByteArray encode(quint64 id, const QString& url, const QVector<Clip>& clips, QString& error);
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
