import SwiftUI

// 通过别名使用原有的状态属性包装器，兼容缺少 SwiftUIMacros 插件的命令行工具。
private typealias ConnectionViewState<Value> = SwiftUI.State<Value>

private struct ConnectionLabel: View {
    let host: HostProfile

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(host.name).fontWeight(.medium)
            if !host.isLocal {
                Text(host.displayAddress)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .truncationMode(.middle)
            }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .help(host.isLocal ? host.name : "\(host.name)\n\(host.urlString)")
    }
}

private struct ConnectionButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Highlight(configuration: configuration)
    }

    private struct Highlight: View {
        let configuration: ButtonStyleConfiguration
        @ConnectionViewState private var hovered = false

        var body: some View {
            configuration.label
                .contentShape(Rectangle())
                .background {
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color.primary.opacity(configuration.isPressed ? 0.14 : hovered ? 0.07 : 0))
                }
                .onHover { hovered = $0 }
        }
    }
}

/// 由原生弹出面板承载。连接和新窗口各自是完整的按钮，互不遮挡。
struct ConnectionPicker: View {
    enum Action {
        case select(HostProfile, newWindow: Bool)
        case add, manage, dismiss
    }

    let hosts: [HostProfile]
    let currentID: String?
    let perform: (Action) -> Void

    var body: some View {
        VStack(spacing: 2) {
            if !hosts.isEmpty {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(hosts, id: \.id) { host in
                            row(host)
                        }
                    }
                }
                .frame(height: CGFloat(min(hosts.count, 7)) * 46)
                Divider().padding(.vertical, 4)
            }
            command("添加连接…", symbol: "plus", action: .add)
            command("管理连接…", symbol: "gearshape", action: .manage)
        }
        .buttonStyle(ConnectionButtonStyle())
        .padding(7)
        .frame(width: 288)
        .onExitCommand { perform(.dismiss) }
    }

    private func row(_ host: HostProfile) -> some View {
        let current = currentID == host.id
        return HStack(spacing: 2) {
            Button { perform(.select(host, newWindow: false)) } label: {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark")
                        .font(.body.bold())
                        .foregroundStyle(Color.accentColor)
                        .opacity(current ? 1 : 0)
                        .frame(width: 18)
                        .accessibilityHidden(true)
                    ConnectionLabel(host: host)
                }
                .padding(.horizontal, 7)
                .frame(height: 44)
            }
            .accessibilityAddTraits(current ? .isSelected : [])
            Button { perform(.select(host, newWindow: true)) } label: {
                Image(systemName: "arrow.up.right.square")
                    .font(.system(size: 15))
                    .foregroundStyle(.secondary)
                    .frame(width: 34, height: 34)
            }
            .help("在新窗口打开「\(host.name)」")
            .accessibilityLabel("在新窗口打开「\(host.name)」")
        }
        .frame(height: 46)
    }

    private func command(_ title: String, symbol: String, action: Action) -> some View {
        Button { perform(action) } label: {
            HStack(spacing: 6) {
                Image(systemName: symbol).frame(width: 18)
                Text(title)
            }
            .padding(.horizontal, 7)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
        }
    }
}

struct ConnectionManager: View {
    @ObservedObject var store: HostStore
    let edit: (HostProfile?) -> Void
    let remove: (HostProfile) -> Void
    let reorder: ([HostProfile]) -> Void
    let setLocal: (Bool) -> Void
    let chooseDirectory: () -> Void
    let done: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("远程连接").font(.headline)
                Spacer()
                if store.remotes.count > 1 {
                    Text("拖动排序，同步调整 ⌘1 至 ⌘9").font(.caption).foregroundStyle(.secondary)
                }
            }
            // 和切换面板一样直接绘制每一行，打开窗口时就显示已有连接。
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(store.remotes, id: \.id) { host in
                        RemoteConnectionRow(
                            host: host,
                            edit: { edit(host) },
                            remove: { remove(host) },
                            moveHere: { moveRemote($0, to: host.id) }
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 128, maxHeight: .infinity)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
            .overlay {
                if store.remotes.isEmpty {
                    Text("还没有远程连接").foregroundStyle(.secondary)
                }
            }
            Divider()
            Toggle(isOn: Binding(get: { store.localEnabled }, set: setLocal)) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("本机服务").font(.headline)
                    Text("开启后，选择「本机」即可在这台 Mac 上运行 Easy Codex。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .toggleStyle(.switch)
            if store.localEnabled {
                LocalDirectoryRow(choose: chooseDirectory)
            }
            Divider()
            HStack {
                Button { edit(nil) } label: { Label("添加连接…", systemImage: "plus") }
                Spacer()
                Button("完成", action: done).keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .onExitCommand(perform: done)
    }

    private func moveRemote(_ id: String, to destinationID: String) -> Bool {
        // 拖动时仍可以在别的窗口添加连接，落下时再按 ID 确定最新位置。
        var hosts = store.remotes
        guard let source = hosts.firstIndex(where: { $0.id == id }),
              let destination = hosts.firstIndex(where: { $0.id == destinationID }),
              source != destination else { return false }
        let host = hosts.remove(at: source)
        hosts.insert(host, at: destination)
        reorder(hosts)
        return true
    }
}

private struct RemoteConnectionRow: View {
    let host: HostProfile
    let edit: () -> Void
    let remove: () -> Void
    let moveHere: (String) -> Bool
    @ConnectionViewState private var targeted = false

    var body: some View {
        HStack(spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: "line.3.horizontal").foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
                ConnectionLabel(host: host)
            }
            .contentShape(Rectangle())
            .draggable(host.id)
            Button("编辑…", action: edit)
            Button("删除", role: .destructive, action: remove)
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 12)
        .frame(height: 48)
        .background(Color.accentColor.opacity(targeted ? 0.12 : 0))
        .dropDestination(for: String.self) { ids, _ in
            guard ids.count == 1, let id = ids.first else { return false }
            return moveHere(id)
        } isTargeted: { targeted = $0 }
    }
}

private struct LocalDirectoryRow: View {
    let choose: () -> Void
    @ConnectionViewState private var path = ServerLocator.locate()?.path ?? ServerLocator.configuredPath

    var body: some View {
        HStack {
            Text("服务程序目录")
            Text(path ?? "自动查找")
                .lineLimit(1).truncationMode(.middle)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(path ?? "启动时查找 Easy Codex 的程序文件夹")
            if ServerLocator.configuredPath != nil {
                Text("由启动设置指定").font(.caption)
            } else {
                Button("选择…") {
                    choose()
                    path = ServerLocator.locate()?.path
                }
            }
        }
        .controlSize(.small)
    }
}
