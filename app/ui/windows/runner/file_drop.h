#ifndef RUNNER_FILE_DROP_H_
#define RUNNER_FILE_DROP_H_

#include <windows.h>

#include <ole2.h>

#include <functional>
#include <string>
#include <vector>

// Files dragged onto the window from Explorer (OLE drag and drop): the paths
// of what's dropped go to |dropped|, on the window's own thread. Made with a
// reference held by its maker, who lets it go with Release.
class FileDrop : public IDropTarget {
 public:
  explicit FileDrop(std::function<void(std::vector<std::string>)> dropped);

  FileDrop(const FileDrop&) = delete;
  FileDrop& operator=(const FileDrop&) = delete;

  // IUnknown
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** object) override;
  ULONG STDMETHODCALLTYPE AddRef() override;
  ULONG STDMETHODCALLTYPE Release() override;

  // IDropTarget
  HRESULT STDMETHODCALLTYPE DragEnter(IDataObject* data, DWORD keys,
                                      POINTL at, DWORD* effect) override;
  HRESULT STDMETHODCALLTYPE DragOver(DWORD keys, POINTL at,
                                     DWORD* effect) override;
  HRESULT STDMETHODCALLTYPE DragLeave() override;
  HRESULT STDMETHODCALLTYPE Drop(IDataObject* data, DWORD keys, POINTL at,
                                 DWORD* effect) override;

 private:
  virtual ~FileDrop() = default;

  LONG references_ = 1;
  // Whether what's being dragged over the window is files.
  bool files_ = false;
  std::function<void(std::vector<std::string>)> dropped_;
};

#endif  // RUNNER_FILE_DROP_H_
