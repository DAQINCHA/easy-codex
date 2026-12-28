import Foundation

enum ServerStartResult {
    case ready
    case failed(String)
}

/// 仅管理本窗口组自己启动的 Node。复用已有服务时 process 始终为空。
final class ServerProcess {
    static let defaultPort = 8899
    static let configuredPort: Int = {
        let env = ProcessInfo.processInfo.environment
        let configured = env["EASY_CODEX_PORT"] ?? ""
        guard let port = Int(configured.isEmpty ? (env["PORT"] ?? "") : configured),
              (1...65535).contains(port) else { return ServerProcess.defaultPort }
        return port
    }()

    let port: Int
    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)/")! }
    var isProcessRunning: Bool { process?.isRunning ?? false }

    private var process: Process?
    private var completion: ((ServerStartResult) -> Void)?
    private var deadline = Date.distantFuture
    private let probes: URLSession

    private final class LocalProbe: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    init(port: Int) {
        self.port = port
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 2
        config.waitsForConnectivity = false
        config.urlCredentialStorage = nil
        probes = URLSession(configuration: config, delegate: LocalProbe(), delegateQueue: .main)
    }

    func start(completion: @escaping (ServerStartResult) -> Void) {
        self.completion = completion
        if let message = ServerLocator.migrationMessage("PORT") {
            finish(.failed(message))
            return
        }
        probe()
    }

    private struct Health: Decodable {
        let ok: Bool
        let agent: String
        let status: String
        let version: String

        // /api/health 的 ok 只描述连接状态。离线时也要允许页面重连。
        var isEasyCodex: Bool {
            !agent.isEmpty && !version.isEmpty && !status.isEmpty && (ok || status == "disconnected")
        }
    }

    private func probe() {
        guard completion != nil else { return }
        let url = baseURL.appendingPathComponent("api/health")
        probes.dataTask(with: url) { [weak self] data, response, error in
            guard let self, self.completion != nil else { return }
            if (response as? HTTPURLResponse)?.statusCode == 200,
               let data, let health = try? JSONDecoder().decode(Health.self, from: data), health.isEasyCodex {
                self.finish(.ready)
            } else if (error as? URLError)?.code != .cannotConnectToHost {
                self.finish(.failed("无法确认本机端口 \(self.port) 上的服务是 Easy Codex。请检查端口占用情况。"))
            } else if self.process == nil {
                self.launch()
            } else if Date() >= self.deadline {
                self.finish(.failed("本机服务启动超时。请在服务程序目录运行 node server.js 查看原因。"))
            } else {
                self.scheduleProbe()
            }
        }.resume()
    }

    private func scheduleProbe() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.probe() }
    }

    private func launch() {
        if let message = ServerLocator.migrationMessage("DIR", "NODE") {
            finish(.failed(message))
            return
        }
        guard let directory = ServerLocator.locate() else {
            finish(.failed("未找到 Easy Codex 服务程序。请在「连接 → 管理连接 → 本机服务」中选择服务程序目录，或切换到远程连接。"))
            return
        }
        var bins = NodeLocator.binDirectories()
        guard let node = NodeLocator.locate(in: bins) else {
            finish(.failed("未找到 Node.js。需要 Node.js 24 或更新版本，可用 EASY_CODEX_NODE 指定可执行文件路径。"))
            return
        }
        bins.insert(URL(fileURLWithPath: node).deletingLastPathComponent().path, at: 0)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = bins.joined(separator: ":")
        // 本机服务不继承任何网络监听或首次设密地址，包括早期版本会读取的变量。
        for prefix in ["EASY_CODEX_", "EASYTELL_", "BATON_"] {
            for key in ["PORT", "HOST", "LISTEN", "SETUP_HOST"] { env[prefix + key] = nil }
        }
        env["EASY_CODEX_PORT"] = String(port)
        env["EASY_CODEX_HOST"] = "127.0.0.1"

        let task = Process()
        task.executableURL = URL(fileURLWithPath: node)
        task.arguments = ["server.js"]
        task.currentDirectoryURL = directory
        task.environment = env
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        task.terminationHandler = { [weak self] ended in
            DispatchQueue.main.async {
                self?.finish(.failed("本机服务启动失败（退出码 \(ended.terminationStatus)）。请确认 Node.js 版本至少为 24，旧设置已改用 EASY_CODEX_ 前缀，并在项目目录运行 node server.js 查看原因。"))
            }
        }
        do {
            try task.run()
        } catch {
            finish(.failed("无法启动 Node.js。\(error.localizedDescription)"))
            return
        }
        process = task
        deadline = Date().addingTimeInterval(20)
        scheduleProbe()
    }

    private func finish(_ result: ServerStartResult) {
        guard let callback = completion else { return }
        completion = nil
        if case .failed = result { stopAndWait() }
        else { probes.finishTasksAndInvalidate() }
        callback(result)
    }

    func stopAndWait(timeout: TimeInterval = 8) {
        completion = nil
        probes.invalidateAndCancel()
        guard let process, process.isRunning else { return }
        // 给 server.js 时间关闭 Codex 和连接。
        process.terminate()
        let limit = Date().addingTimeInterval(timeout)
        while process.isRunning && Date() < limit { usleep(100_000) }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
}
