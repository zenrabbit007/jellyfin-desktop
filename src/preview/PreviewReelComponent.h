#ifndef PREVIEWREELCOMPONENT_H
#define PREVIEWREELCOMPONENT_H

#include <QObject>
#include <QVariantList>

#include "core/ComponentManager.h"

class QThread;
class PreviewReelWorker;

///////////////////////////////////////////////////////////////////////////////////////////////////
/// Exposes on-the-fly highlight reels to the web client.
///
/// The library grid asks for a reel when the pointer rests on a video card. The
/// reel is built from the item's own stream by a private mpv instance, so it
/// works for every item without a server-side task having generated anything
/// for it beforehand, and for formats the browser cannot decode by itself.
class PreviewReelComponent : public ComponentBase
{
  Q_OBJECT
  DEFINE_SINGLETON(PreviewReelComponent);

public:
  explicit PreviewReelComponent(QObject* parent = nullptr);
  ~PreviewReelComponent() override;

  const char* componentName() override { return "previewReel"; }
  bool componentExport() override { return true; }
  bool componentInitialize() override;

  /// Asks for a silent highlight reel of url, delivered through reelReady() or
  /// reelFailed(). cacheKey identifies the request; the caller only gets an
  /// answer for the request it asked for last.
  ///
  /// durationMs (0 if unknown) and the chapter positions let the worker skip
  /// reading them from the stream, which is the slower half of a reel. The web
  /// client has both in the item it already loaded for the card.
  ///
  /// maxClips > 0 builds only that many clips of the reel; the client asks for
  /// a short one first so something is on screen quickly, then for all of them.
  /// height and bitrate of the video stream pick how many clips the reel gets:
  /// expensive sources get fewer, longer ones because each clip is a seek.
  Q_INVOKABLE void requestReel(const QString& cacheKey, const QString& url, qint64 durationMs,
                               const QVariantList& chapterStartsMs, int maxClips, qint64 height,
                               qint64 bitrate);

  /// Drops the request that is being built, for example because the pointer
  /// left the card. A late answer for it is never delivered.
  Q_INVOKABLE void cancel();

Q_SIGNALS:
  /// data is a base64 encoded WebM with no audio track.
  void reelReady(const QString& cacheKey, const QString& data, int clipCount);
  void reelFailed(const QString& cacheKey, const QString& error);

private:
  void ensureWorker();
  void onReady(quint64 id, const QString& cacheKey, const QString& data, int clipCount);
  void onFailed(quint64 id, const QString& cacheKey, const QString& error);

  QThread* m_thread = nullptr;
  PreviewReelWorker* m_worker = nullptr;
  quint64 m_nextRequestId = 0;
  quint64 m_latestRequestId = 0;
};

#endif // PREVIEWREELCOMPONENT_H
