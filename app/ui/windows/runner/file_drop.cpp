#include "file_drop.h"

#include <shellapi.h>

#include <utility>

#include "utils.h"

namespace {

// Files, as Explorer hands them over.
FORMATETC FilesFormat() {
  FORMATETC format{};
  format.cfFormat = CF_HDROP;
  format.ptd = nullptr;
  format.dwAspect = DVASPECT_CONTENT;
  format.lindex = -1;
  format.tymed = TYMED_HGLOBAL;
  return format;
}

}  // namespace

FileDrop::FileDrop(std::function<void(std::vector<std::string>)> dropped)
    : dropped_(std::move(dropped)) {}

HRESULT FileDrop::QueryInterface(REFIID id, void** object) {
  if (object == nullptr) {
    return E_POINTER;
  }
  if (IsEqualIID(id, IID_IUnknown) || IsEqualIID(id, IID_IDropTarget)) {
    *object = static_cast<IDropTarget*>(this);
    AddRef();
    return S_OK;
  }
  *object = nullptr;
  return E_NOINTERFACE;
}

ULONG FileDrop::AddRef() {
  return static_cast<ULONG>(::InterlockedIncrement(&references_));
}

ULONG FileDrop::Release() {
  const LONG left = ::InterlockedDecrement(&references_);
  if (left == 0) {
    delete this;
  }
  return static_cast<ULONG>(left);
}

HRESULT FileDrop::DragEnter(IDataObject* data, DWORD, POINTL, DWORD* effect) {
  FORMATETC format = FilesFormat();
  files_ = data != nullptr && data->QueryGetData(&format) == S_OK;
  *effect = files_ ? DROPEFFECT_COPY : DROPEFFECT_NONE;
  return S_OK;
}

HRESULT FileDrop::DragOver(DWORD, POINTL, DWORD* effect) {
  *effect = files_ ? DROPEFFECT_COPY : DROPEFFECT_NONE;
  return S_OK;
}

HRESULT FileDrop::DragLeave() {
  files_ = false;
  return S_OK;
}

HRESULT FileDrop::Drop(IDataObject* data, DWORD, POINTL, DWORD* effect) {
  *effect = DROPEFFECT_NONE;
  files_ = false;
  FORMATETC format = FilesFormat();
  STGMEDIUM medium{};
  if (data == nullptr || data->GetData(&format, &medium) != S_OK) {
    return S_OK;
  }
  std::vector<std::string> paths;
  const auto drop = static_cast<HDROP>(medium.hGlobal);
  const UINT count = ::DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
  for (UINT i = 0; i < count; i++) {
    const UINT length = ::DragQueryFileW(drop, i, nullptr, 0);
    if (length == 0) {
      continue;
    }
    std::wstring path(length + 1, L'\0');
    if (::DragQueryFileW(drop, i, path.data(), length + 1) == 0) {
      continue;
    }
    path.resize(length);
    std::string utf8 = Utf8FromUtf16(path.c_str());
    if (!utf8.empty()) {
      paths.push_back(std::move(utf8));
    }
  }
  ::ReleaseStgMedium(&medium);
  if (!paths.empty()) {
    *effect = DROPEFFECT_COPY;
    dropped_(std::move(paths));
  }
  return S_OK;
}
