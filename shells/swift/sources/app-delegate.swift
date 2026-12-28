import AppKit
import SwiftUI

private final class ConnectionManagerWindow: NSWindow {
    weak var sourceController: ShellWindowController?

    override func cancelOperation(_ sender: Any?) { performClose(sender) }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let store = HostStore()
    private var controllers: [ShellWindowController] = []
    private weak var lastActiveController: ShellWindowController?
    private weak var pendingSelection: ShellWindowController?
    private var hostsMenu: NSMenu?
    private var picker: NSPopover?
    private var managerWindow: ConnectionManagerWindow?
    private var localServer: ServerProcess?
    private var localServerStarting = false
    private var localServerWaiters: [(ServerStartResult) -> Void] = []
    private var signalSources: [DispatchSourceSignal] = []

    private let localPort = ServerProcess.configuredPort

    func applicationDidFinishLaunching(_ notification: Notification) {
        NotificationBridge.shared.install()
        buildMenu()
        installSignalHandlers()
        let initialHost = resolveInitialHost()
        openWindow(for: initialHost, isPrimary: true, remember: false)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func resolveInitialHost() -> HostProfile? {
        let env = ProcessInfo.processInfo.environment
        let url = env["EASY_CODEX_REMOTE_URL"].flatMap(HostStore.normalizeURL)
        if let message = ServerLocator.migrationMessage(url == nil ? "REMOTE_URL" : "REMOTE_NAME") {
            let alert = NSAlert()
            alert.messageText = "远程连接设置需要更新"
            alert.informativeText = message
            alert.runModal()
            return nil
        }
        if let url {
            let label = (env["EASY_CODEX_REMOTE_NAME"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return HostProfile(id: "env-remote", name: label.isEmpty ? (url.host ?? "远程连接") : label, kind: .remote, urlString: url.absoluteString)
        }
        return store.activeHost()
    }

    private func activeController() -> ShellWindowController? {
        if let keyWindow = NSApp.keyWindow, let matched = controllers.first(where: { $0.window === keyWindow }) { return matched }
        if let last = lastActiveController, controllers.contains(where: { $0 === last }) { return last }
        return controllers.first
    }

    private func openWindow(for host: HostProfile?, isPrimary: Bool = false, remember: Bool = true) {
        let controller = ShellWindowController(host: host ?? .localDefault, isPrimaryWindow: isPrimary)
        controller.onManage = { [weak self] target in self?.showManager(for: target) }
        controller.onRetry = { [weak self] target in self?.connect(controller: target, to: target.host, remember: false) }
        controller.onRequestHostMenu = { [weak self] target, view, rect in
            guard let self else { return }
            if target.isChoosingHost && self.store.hosts.isEmpty { self.addConnection(for: target) }
            else { self.showPicker(for: target, from: view, rect: rect) }
        }
        // 只记住最后一次主动选择且已进入主界面的连接。新窗口、刷新和登录页不抢占它。
        controller.onConnected = { [weak self] target in
            guard let self, self.pendingSelection === target else { return }
            self.pendingSelection = nil
            self.store.setActiveHostId(target.host.id)
        }
        controller.onBecomeKey = { [weak self] target in self?.lastActiveController = target; self?.rebuildHostsMenu() }
        controller.onClose = { [weak self] target in
            self?.controllers.removeAll(where: { $0 === target })
            if self?.lastActiveController === target { self?.lastActiveController = self?.controllers.first }
            self?.rebuildHostsMenu()
        }
        if !isPrimary, let anchor = activeController()?.window {
            controller.window.setFrameOrigin(NSPoint(x: anchor.frame.origin.x + 28, y: anchor.frame.origin.y - 28))
        }
        controllers.append(controller)
        lastActiveController = controller
        if host == nil { controller.showWelcome() }
        controller.window.makeKeyAndOrderFront(nil)
        controller.alignTrafficLights()
        if let host { connect(controller: controller, to: host, remember: remember) }
    }

    private func connect(controller: ShellWindowController, to host: HostProfile, remember: Bool) {
        guard !host.isLocal || store.localEnabled else { return }
        if remember { pendingSelection = controller }
        controller.setHost(host)
        controller.showStarting()
        rebuildHostsMenu()

        if host.isLocal {
            let expectedId = host.id
            ensureLocalServer { [weak self, weak controller] result in
                guard let self, let controller, !controller.isChoosingHost, controller.host.id == expectedId else { return }
                switch result {
                case .ready:
                    guard let url = self.localServer?.baseURL else {
                        controller.showFailure("本机服务地址无效，请重试。")
                        return
                    }
                    controller.load(url)
                case .failed(let message):
                    controller.showFailure(message)
                }
            }
            return
        }

        guard let remoteURL = host.remoteURL else {
            controller.showFailure("「\(host.name)」的地址无效。请在「连接 → 管理连接」中修正地址。")
            return
        }
        controller.load(remoteURL)
    }

    private func ensureLocalServer(completion: @escaping (ServerStartResult) -> Void) {
        if localServerStarting { localServerWaiters.append(completion); return }
        if localServer?.isProcessRunning == true {
            completion(.ready); return
        }
        let server = ServerProcess(port: localPort)
        localServer = server
        localServerStarting = true
        localServerWaiters.append(completion)

        server.start { [weak self, weak server] result in
            guard let self, let server, self.localServer === server else { return }
            self.localServerStarting = false
            let waiters = self.localServerWaiters
            self.localServerWaiters.removeAll()
            if case .failed = result { self.localServer = nil }
            for waiter in waiters { waiter(result) }
        }
    }

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            signalSources.append(source)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        localServer?.stopAndWait()
        return .terminateNow
    }

    // MARK: - 菜单

    private func menuItem(
        _ title: String,
        action: Selector? = nil,
        key: String = "",
        modifiers: NSEvent.ModifierFlags? = nil,
        target: AnyObject? = nil,
        represented: Any? = nil
    ) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        if let modifiers { item.keyEquivalentModifierMask = modifiers }
        item.target = target
        item.representedObject = represented
        return item
    }

    private func buildMenu() {
        let mainMenu = NSMenu()
        func addSubmenu(_ title: String, _ populate: (NSMenu) -> Void) -> NSMenu {
            let item = NSMenuItem()
            let sub = NSMenu(title: title)
            populate(sub)
            item.submenu = sub
            mainMenu.addItem(item)
            return sub
        }

        _ = addSubmenu("") { m in
            m.addItem(menuItem("关于 Easy Codex", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:))))
            m.addItem(.separator())
            m.addItem(menuItem("隐藏 Easy Codex", action: #selector(NSApplication.hide(_:)), key: "h"))
            m.addItem(.separator())
            m.addItem(menuItem("关闭窗口", action: #selector(NSWindow.performClose(_:)), key: "w"))
            m.addItem(.separator())
            m.addItem(menuItem("退出 Easy Codex", action: #selector(NSApplication.terminate(_:)), key: "q"))
        }
        _ = addSubmenu("编辑") { m in
            m.addItem(menuItem("撤销", action: Selector(("undo:")), key: "z"))
            m.addItem(menuItem("重做", action: Selector(("redo:")), key: "z", modifiers: [.command, .shift]))
            m.addItem(.separator())
            m.addItem(menuItem("剪切", action: #selector(NSText.cut(_:)), key: "x"))
            m.addItem(menuItem("复制", action: #selector(NSText.copy(_:)), key: "c"))
            m.addItem(menuItem("粘贴", action: #selector(NSText.paste(_:)), key: "v"))
            m.addItem(menuItem("全选", action: #selector(NSText.selectAll(_:)), key: "a"))
            m.addItem(.separator())
            m.addItem(menuItem("查找会话", action: #selector(findSessions), key: "f", target: self))
        }
        _ = addSubmenu("显示") { m in
            m.addItem(menuItem("重新载入", action: #selector(reloadPage), key: "r", target: self))
            m.addItem(menuItem("切换全屏", action: #selector(NSWindow.toggleFullScreen(_:)), key: "f", modifiers: [.control, .command]))
        }
        self.hostsMenu = addSubmenu("连接") { _ in }
        rebuildHostsMenu()
        NSApp.mainMenu = mainMenu
    }

    private func rebuildHostsMenu() {
        guard let menu = hostsMenu else { return }
        menu.removeAllItems()
        let hosts = store.hosts
        let current = activeController()
        for (index, host) in hosts.enumerated() {
            let key = index < 9 ? "\(index + 1)" : ""
            let title = host.isLocal ? host.name : "\(host.name) · \(host.displayAddress)"
            let item = menuItem(title, action: #selector(switchHostMenuItem(_:)), key: key,
                                target: self, represented: host.id)
            item.state = current?.isChoosingHost == false && current?.host.id == host.id ? .on : .off
            menu.addItem(item)

            // 系统菜单按住 Option 在原位显示新窗口操作，不再复制一份子菜单。
            let alternate = menuItem("在新窗口打开「\(title)」", action: #selector(switchHostMenuItem(_:)),
                                     key: key, modifiers: [.command, .option], target: self, represented: host.id)
            alternate.isAlternate = true
            menu.addItem(alternate)
        }
        if !hosts.isEmpty { menu.addItem(.separator()) }
        menu.addItem(menuItem("添加连接…", action: #selector(addConnectionMenuItem), key: "n",
                              modifiers: [.command, .shift], target: self))
        menu.addItem(menuItem("管理连接…", action: #selector(manageConnectionsMenuItem), target: self))
    }

    @objc private func reloadPage() { activeController()?.reload() }
    @objc private func findSessions() { activeController()?.focusSearch() }
    @objc private func addConnectionMenuItem() { addConnection(for: activeController()) }
    @objc private func manageConnectionsMenuItem() { showManager(for: activeController()) }

    @objc private func switchHostMenuItem(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String,
              let host = store.hosts.first(where: { $0.id == id }) else { return }
        select(host, for: activeController(), newWindow: sender.isAlternate)
    }

    private func select(_ host: HostProfile, for target: ShellWindowController?, newWindow: Bool = false) {
        picker?.close()
        if newWindow {
            openWindow(for: host, remember: false)
        } else if let target {
            guard target.isChoosingHost || target.host.id != host.id else { return }
            connect(controller: target, to: host, remember: true)
        } else {
            openWindow(for: host, isPrimary: controllers.isEmpty)
        }
    }

    private func showPicker(for target: ShellWindowController, from view: NSView, rect: NSRect) {
        picker?.close()
        guard let content = target.window.contentView else { return }
        let popover = NSPopover()
        popover.behavior = .transient
        let currentID = target.isChoosingHost ? nil : target.host.id
        let choices = ConnectionPicker(hosts: store.hosts, currentID: currentID) { [weak self, weak target] action in
            guard let self, let target else { return }
            switch action {
            case .select(let host, let newWindow): self.select(host, for: target, newWindow: newWindow)
            case .add: self.addConnection(for: target)
            case .manage: self.showManager(for: target)
            case .dismiss: self.picker?.close()
            }
        }
        let controller = NSHostingController(rootView: choices)
        popover.contentViewController = controller
        popover.contentSize = controller.view.fittingSize
        picker = popover
        popover.show(relativeTo: view.convert(rect, to: content), of: content, preferredEdge: .minY)
    }

    private func addConnection(for target: ShellWindowController?) {
        picker?.close()
        if let host = presentHostEditor(existing: nil) { select(host, for: target) }
    }

    private func showManager(for target: ShellWindowController?) {
        picker?.close()
        // 让弹出菜单先处理完本次点击，管理窗口和主窗口共用正常的事件循环。
        DispatchQueue.main.async { [weak self, weak target] in
            guard let self else { return }
            let window = self.managerWindow ?? self.makeManagerWindow()
            self.managerWindow = window
            window.sourceController = target
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        }
    }

    private func makeManagerWindow() -> ConnectionManagerWindow {
        let window = ConnectionManagerWindow(
            contentRect: NSRect(x: 0, y: 0, width: 480, height: 430),
            styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false
        )
        window.title = "管理连接"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
        let manager = ConnectionManager(
            store: store,
            edit: { [weak self, weak window] host in
                guard let self, let window, let saved = self.presentHostEditor(existing: host) else { return }
                // 原窗口可能已经关闭。此时单独打开，避免切换其他窗口的连接。
                let target = self.controllers.first { $0 === window.sourceController }
                self.select(saved, for: target)
                window.performClose(nil)
                target?.window.makeKeyAndOrderFront(nil)
            },
            remove: { [weak self] host in self?.deleteRemote(host) },
            reorder: { [weak self] hosts in
                guard let self else { return }
                self.store.saveRemotes(hosts)
                self.rebuildHostsMenu()
            },
            setLocal: { [weak self] enabled in self?.setLocalEnabled(enabled) },
            chooseDirectory: { [weak self] in self?.chooseLocalDirectory() },
            done: { [weak window] in window?.performClose(nil) }
        )
        window.contentView = NSHostingView(rootView: manager)
        window.center()
        return window
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow, window === managerWindow else { return }
        managerWindow = nil
    }

    private func confirm(_ title: String, detail: String, action: String) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: action).hasDestructiveAction = true
        return alert.runModal() == .alertSecondButtonReturn
    }

    private func deleteRemote(_ host: HostProfile) {
        guard confirm("删除连接「\(host.name)」？",
                      detail: "从这台 Mac 移除 \(host.urlString)，使用它的窗口会回到连接选择页。服务器上的会话和文件会保留。",
                      action: "删除") else { return }
        store.removeRemote(id: host.id)
        for controller in controllers where controller.host.id == host.id {
            controller.showWelcome()
        }
        rebuildHostsMenu()
    }

    private var localWindows: [ShellWindowController] {
        controllers.filter { $0.host.isLocal && !$0.isChoosingHost }
    }

    private func setLocalEnabled(_ enabled: Bool) {
        if !enabled {
            guard resetLocalServer(disabling: true) else { return }
            for controller in localWindows { controller.showWelcome() }
        }
        store.setLocalEnabled(enabled)
        rebuildHostsMenu()
    }

    private func chooseLocalDirectory() {
        guard store.localEnabled, let picked = ServerLocator.askUser() else { return }
        if picked == ServerLocator.locate() {
            ServerLocator.save(picked)
            return
        }
        guard resetLocalServer(disabling: false) else { return }
        ServerLocator.save(picked)
        for controller in localWindows {
            connect(controller: controller, to: .localDefault, remember: false)
        }
    }

    // 仅停止客户端自己启动的服务。即使所有窗口都已切走，后台仍可能有本机任务。
    private func resetLocalServer(disabling: Bool) -> Bool {
        let ownsService = localServerStarting || localServer?.isProcessRunning == true
        if ownsService || !localWindows.isEmpty {
            let title = disabling ? "关闭本机服务？" : "更换服务程序目录？"
            var detail = disabling ? "使用本机的窗口会回到连接选择页，目录设置会保留。" : "使用本机的窗口会重新连接。"
            if ownsService { detail += "客户端启动的本机服务将停止，可能中断正在执行的任务。请先等任务完成。" }
            else { detail += "独立启动的服务会继续运行。" }
            guard confirm(title, detail: detail, action: disabling ? "关闭" : "更换") else { return false }
        }
        localServer?.stopAndWait()
        localServer = nil
        localServerStarting = false
        localServerWaiters.removeAll()
        return true
    }

    // 只有选择「保存并连接」才返回需要在当前窗口打开的连接。
    private func presentHostEditor(existing: HostProfile?) -> HostProfile? {
        let isEditing = existing != nil
        let alert = NSAlert()
        alert.messageText = isEditing ? "编辑连接" : "添加连接"
        alert.informativeText = "填入可信的 Easy Codex 服务地址。需要密码时，请在登录页输入。"

        let width: CGFloat = 360
        let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: 108))
        let nameLabel = NSTextField(labelWithString: "连接名称")
        nameLabel.frame = NSRect(x: 0, y: 88, width: width, height: 18)
        nameLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        let nameField = NSTextField(frame: NSRect(x: 0, y: 60, width: width, height: 24))
        nameField.placeholderString = "例如：Ubuntu 局域网 / Ubuntu Tailscale"
        nameField.stringValue = existing?.name ?? ""
        let urlLabel = NSTextField(labelWithString: "服务地址")
        urlLabel.frame = NSRect(x: 0, y: 32, width: width, height: 18)
        urlLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        let urlField = NSTextField(frame: NSRect(x: 0, y: 4, width: width, height: 24))
        urlField.placeholderString = "http://192.168.1.10:8899 或 https://ubuntu.tailnet.ts.net"
        urlField.stringValue = existing?.urlString ?? ""
        [nameLabel, nameField, urlLabel, urlField].forEach { container.addSubview($0) }

        alert.accessoryView = container
        alert.addButton(withTitle: isEditing ? "保存" : "保存并连接")
        alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        if !isEditing { alert.addButton(withTitle: "仅保存") }
        alert.window.initialFirstResponder = nameField

        while true {
            let choice = alert.runModal()
            guard choice == .alertFirstButtonReturn || (!isEditing && choice == .alertThirdButtonReturn) else { return nil }
            let name = nameField.stringValue
            let url = urlField.stringValue
            let result = existing.map { store.updateRemote(id: $0.id, name: name, rawURL: url) }
                ?? store.addRemote(name: name, rawURL: url)
            switch result {
            case .success(let saved):
                rebuildHostsMenu()
                guard let existing else { return choice == .alertFirstButtonReturn ? saved : nil }
                for controller in controllers where controller.host.id == existing.id {
                    if existing.urlString == saved.urlString { controller.updateHostLabel(saved) }
                    else { connect(controller: controller, to: saved, remember: false) }
                }
                return nil
            case .failure(let error):
                alert.alertStyle = .warning
                alert.informativeText = error.localizedDescription
            }
        }
    }
}
