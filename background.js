// Toolbar button: open the dashboard for the current tab, remembering its window and container
// so the crawler tab uses the same login session.
browser.action.onClicked.addListener(async (tab) => {
  const params = new URLSearchParams();
  if (tab) {
    if (tab.url && /^https?:/i.test(tab.url)) params.set('url', tab.url);
    if (tab.windowId != null) params.set('windowId', String(tab.windowId));
    if (tab.cookieStoreId) params.set('cookieStoreId', tab.cookieStoreId);
  }
  const props = { url: browser.runtime.getURL('dashboard.html') + '?' + params.toString() };
  if (tab && tab.index != null) props.index = tab.index + 1;
  if (tab && tab.windowId != null) props.windowId = tab.windowId;
  try {
    await browser.tabs.create(props);
  } catch {
    // e.g. a private window the extension is not allowed in
    delete props.windowId;
    delete props.index;
    await browser.tabs.create(props);
  }
});
