// 仅在当前窗口的 Easy Codex 主页面运行。原生窗口和网页均使用左上角为原点的逻辑坐标。
((css, name, tip, kind, controlsEnd) => {
  const root = document.documentElement;
  const bar = document.querySelector('.topbar');
  const brand = bar?.querySelector('.window-brand');
  const actions = bar?.querySelector('.top-actions');
  const panel = actions?.querySelector('#toggleSidePanel');
  if (!brand || !panel) return false;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);

  // 权限查询可能早于或晚于网页初始化。安装时同步一次，之后跟随系统授权变化。
  const options = document.getElementById('notificationOptions');
  const hint = document.getElementById('notifySystemHint');
  if (options && hint && window.Notification?.codexShell) {
    const guidance = document.createElement('small');
    hint.style.display = 'none';
    hint.after(guidance);
    function refreshPermission() {
      guidance.textContent = Notification.permission === 'denied'
        ? '请在 Mac 系统设置的「通知」中允许 Easy Codex 发送通知'
        : '切换到其他窗口时在 Mac 上提醒';
      // 沿用网页打开通知菜单时的同步逻辑，不改个人通知开关。
      options.dispatchEvent(new Event('toggle'));
    }
    window.addEventListener('codex-shell-permission', refreshPermission);
    refreshPermission();
  }

  const button = document.createElement('button');
  button.id = 'macHostSwitch';
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-describedby', 'statusText');
  const label = document.createElement('span');
  let hostName;
  button.append(label);
  const sidebar = document.getElementById('sidebar');
  const product = document.querySelector('.sidebar-product');
  const signedIn = !!document.querySelector('meta[name="webui-config"]');
  if (sidebar && product && signedIn) {
    sidebar.prepend(product);
    product.append(button);
    new ResizeObserver(fitHostLabel).observe(product);
  } else {
    actions.insertBefore(button, panel);
  }
  button.addEventListener('click', event => {
    event.stopPropagation();
    const rect = button.getBoundingClientRect();
    window.webkit.messageHandlers.shellHosts.postMessage({x: rect.left, y: rect.bottom, width: rect.width});
  });

  const handles = [...document.querySelectorAll('.panel-resizer')];
  let previous = '';
  let pending = 0;
  function report() {
    pending = 0;
    const row = bar.getBoundingClientRect();
    const icon = document.querySelector('#sidebar #sidebarBrandMark')?.getBoundingClientRect();
    const bounds = sidebar?.getBoundingClientRect();
    // 以侧栏自身为参照，开合过渡中的 translateX 不改变左边距。
    const left = icon?.width && bounds?.width ? icon.left - bounds.left : null;
    const hotRects = [];
    for (const item of [...document.querySelectorAll('.topbar button'), ...handles]) {
      const {left: x, top: y, width: w, height: h} = item.getBoundingClientRect();
      if (w && h && y < row.bottom) hotRects.push({x, y, w, h});
    }
    const layout = {
      left,
      center: row.top + row.height / 2,
      height: row.bottom,
      modal: !!document.querySelector('dialog[open]'),
      hotRects
    };
    const key = JSON.stringify(layout);
    if (key === previous) return;
    previous = key;
    root.style.setProperty('--mac-toolbar-height', row.bottom + 'px');
    window.webkit.messageHandlers.shellLayout.postMessage(layout);
  }
  function schedule() {
    if (!pending) pending = requestAnimationFrame(report);
  }
  // 侧栏变窄时不截断连接名，悬停提示和读屏始终保留全名。
  function fitHostLabel() {
    label.textContent = hostName;
    if (button.dataset.hostKind === 'remote' && label.scrollWidth > label.clientWidth) {
      label.textContent = '远程连接';
    }
  }
  function updateHost(name, tip, kind) {
    hostName = name;
    button.dataset.hostKind = kind;
    button.title = tip;
    button.setAttribute('aria-label', '切换连接，当前为' + name);
    fitHostLabel();
    schedule();
  }
  function inset(value) {
    // 预留宽度和左侧内边距必须同帧变化。只暂停本次布局的过渡，保留用户开合侧栏的动画。
    const transition = bar.style.transition;
    bar.style.transition = 'none';
    root.style.setProperty('--mac-controls-end', value + 'px');
    root.classList.toggle('mac-fullscreen', value === 8);
    cancelAnimationFrame(pending);
    report();
    bar.style.transition = transition;
  }
  window.__codexShell = {updateHost, inset};
  updateHost(name, tip, kind);
  inset(controlsEnd);
  const resize = new ResizeObserver(schedule);
  // 对话标题宽度会改变重新生成按钮的位置，直接重新测量可点击区域。
  for (const el of [bar, brand, actions, button, ...handles,
                    ...bar.querySelectorAll('#threadTitle, #regenerateTitle')]) resize.observe(el);
  const changes = new MutationObserver(schedule);
  changes.observe(root, {attributes: true, attributeFilter: ['class']});
  changes.observe(document.body, {attributes: true, subtree: true, attributeFilter: ['open', 'inert']});
  changes.observe(bar, {attributes: true, subtree: true, attributeFilter: ['hidden', 'data-pending-visible']});
  window.addEventListener('resize', schedule);
  bar.addEventListener('transitionend', schedule);
  return signedIn ? 'ready' : 'login';
})
