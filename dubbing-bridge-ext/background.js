chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'GET_TAB_CAPTURE_STREAM_ID') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs?.[0];
      if (!tab) return sendResponse({ error: '활성 탭을 찾을 수 없습니다.' });
      try {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        sendResponse({ streamId, tabId: tab.id });
      } catch (err) {
        sendResponse({ error: err.message });
      }
    });
    return true;
  }
});