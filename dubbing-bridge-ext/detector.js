document.documentElement.dataset.dubBridgeInstalled = '1';
window.postMessage({ __DUB_BRIDGE_INSTALLED__: true }, '*');
window.addEventListener('message', (e) => {
  if (e.data?.__DUB_CHECK_INSTALLED__) {
    window.postMessage({ __DUB_BRIDGE_INSTALLED__: true }, '*');
  }
});