import AppKit
import CryptoKit
import Foundation
import Network
import Security

public enum SecretKey: String, CaseIterable, Identifiable, Sendable {
    case openCodeGoApiKey = "opencode_go_api_key"
    case typesafeJevApiKey = "typesafe_jev_api_key"
    case deepSeekApiKey = "deepseek_api_key"
    case fireworksApiKey = "fireworks_api_key"
    case anthropicApiKey = "anthropic_api_key"
    case geminiApiKey = "gemini_api_key"
    case openAIApiKey = "openai_api_key"
    case openAIAccessToken = "openai_siwc_access_token"
    case openAIRefreshToken = "openai_siwc_refresh_token"
    case openAIClientId = "openai_siwc_client_id"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .openCodeGoApiKey: return "OpenCode API Key"
        case .typesafeJevApiKey: return "TypeSafe Jev API Key"
        case .deepSeekApiKey: return "DeepSeek API Key"
        case .fireworksApiKey: return "Fireworks API Key"
        case .anthropicApiKey: return "Anthropic API Key"
        case .geminiApiKey: return "Gemini API Key"
        case .openAIApiKey: return "OpenAI API Key"
        case .openAIAccessToken: return "OpenAI SIWC Access Token"
        case .openAIRefreshToken: return "OpenAI SIWC Refresh Token"
        case .openAIClientId: return "OpenAI SIWC Client ID"
        }
    }

    public var environmentVariableName: String {
        switch self {
        case .openCodeGoApiKey: return "OPENCODE_API_KEY"
        case .typesafeJevApiKey: return "TYPESAFE_API_KEY"
        case .deepSeekApiKey: return "DEEPSEEK_API_KEY"
        case .fireworksApiKey: return "FIREWORKS_API_KEY"
        case .anthropicApiKey: return "ANTHROPIC_API_KEY"
        case .geminiApiKey: return "GEMINI_API_KEY"
        case .openAIApiKey: return "OPENAI_API_KEY"
        case .openAIAccessToken: return "OPENAI_SIWC_ACCESS_TOKEN"
        case .openAIRefreshToken: return "OPENAI_SIWC_REFRESH_TOKEN"
        case .openAIClientId: return "OPENAI_SIWC_CLIENT_ID"
        }
    }

    public var onboardingNote: String {
        switch self {
        case .openCodeGoApiKey:
            return "Used for fast cloud routing and multi-model orchestration via OpenCode Go."
        case .typesafeJevApiKey:
            return "Powers Tier 1 System-1 reflexes (addressed-to-agent, UI settled, target box grounding)."
        case .deepSeekApiKey:
            return "Low-cost Tier 2 reasoning and planning fallback."
        case .fireworksApiKey:
            return "Fast hosted open-weight planner inference via Fireworks."
        case .anthropicApiKey:
            return "Claude Max and Ultra plans include API credits — generate an API key in console.anthropic.com (or pair with Claude CLI for Tier 3 escalation)."
        case .geminiApiKey:
            return "Used for multimodal vision grounding and fast Gemini Flash turns."
        case .openAIApiKey:
            return "Fallback OpenAI API key for Responses API turns when SIWC OAuth is not active."
        case .openAIAccessToken:
            return "Managed automatically via Sign in with ChatGPT / OpenAI loopback PKCE OAuth."
        case .openAIRefreshToken:
            return "Stored securely in Keychain to refresh OpenAI SIWC sessions."
        case .openAIClientId:
            return "Issued OpenAI SIWC dynamic client ID (oaiapp_...) saved for reauthorization and token refresh."
        }
    }
}

public enum KeychainError: LocalizedError {
    case encodingFailed
    case unexpectedStatus(OSStatus)

    public var errorDescription: String? {
        switch self {
        case .encodingFailed:
            return "Failed to UTF-8 encode secret value."
        case let .unexpectedStatus(status):
            if let message = SecCopyErrorMessageString(status, nil) as String? {
                return "Keychain error (\(status)): \(message)"
            }
            return "Keychain error (\(status))"
        }
    }
}

public final class KeychainSecretsStore: Sendable {
    public static let shared = KeychainSecretsStore()

    private let service: String

    public init(service: String = "com.openskydive.secrets") {
        self.service = service
    }

    public func set(_ value: String, for key: SecretKey) throws {
        guard let data = value.data(using: .utf8) else {
            throw KeychainError.encodingFailed
        }

        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.rawValue
        ]

        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data
        ]

        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }

        if updateStatus == errSecItemNotFound {
            var addQuery = baseQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw KeychainError.unexpectedStatus(addStatus)
            }
            return
        }

        throw KeychainError.unexpectedStatus(updateStatus)
    }

    public func get(_ key: SecretKey) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.rawValue,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainError.unexpectedStatus(status)
        }
        guard let data = item as? Data, let value = String(data: data, encoding: .utf8) else {
            return nil
        }
        return value
    }

    public func delete(_ key: SecretKey) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.rawValue
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.unexpectedStatus(status)
        }
    }

    public func hasSecret(_ key: SecretKey) -> Bool {
        guard let value = try? get(key) else { return false }
        return !value.isEmpty
    }

    /// Exports non-empty Keychain secrets as environment variables for launching the local daemon.
    public func daemonEnvironmentVariables() -> [String: String] {
        var env: [String: String] = [:]
        for key in SecretKey.allCases {
            if let value = try? get(key), !value.isEmpty {
                env[key.environmentVariableName] = value
            }
        }
        return env
    }
}

// MARK: - Loopback 127.0.0.1 PKCE OAuth Helper (OpenAI SIWC)

public struct OAuthProviderConfig: Sendable {
    public static let dynamicRegistrationClientId = "dynamic_agent_client"
    private static let hostIdDefaultsKey = "com.openskydive.siwc.extAgentHostId"

    public var authorizationEndpoint: URL
    public var tokenEndpoint: URL
    public var clientId: String
    public var resource: String
    public var agentNameHint: String
    public var extAgentHostId: String
    public var scopes: [String]
    public var callbackPath: String
    public var preferredPort: UInt16

    public init(
        authorizationEndpoint: URL,
        tokenEndpoint: URL,
        clientId: String,
        resource: String = "https://api.openai.com/v1",
        agentNameHint: String = "OpenSkydive",
        extAgentHostId: String = OAuthProviderConfig.stableExtAgentHostId(),
        scopes: [String] = [
            "openid",
            "profile",
            "email",
            "offline_access",
            "resource.invoke",
            "chatgpt.tokens.use.direct"
        ],
        callbackPath: String = "/auth/callback",
        preferredPort: UInt16 = 1455
    ) {
        self.authorizationEndpoint = authorizationEndpoint
        self.tokenEndpoint = tokenEndpoint
        self.clientId = clientId
        self.resource = resource
        self.agentNameHint = agentNameHint
        self.extAgentHostId = extAgentHostId
        self.scopes = scopes
        self.callbackPath = callbackPath
        self.preferredPort = preferredPort
    }

    private static func isValidHostId(_ value: String) -> Bool {
        if value.hasPrefix("urn:uuid:") {
            let uuidPart = String(value.dropFirst("urn:uuid:".count))
            return UUID(uuidString: uuidPart) != nil
        }
        return value.hasPrefix("urn:ietf:params:oauth:jwk-thumbprint:") || value.hasPrefix("did:key:")
    }

    public static func stableExtAgentHostId() -> String {
        if let envHost = ProcessInfo.processInfo.environment["OPENAI_SIWC_HOST_ID"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envHost.isEmpty,
           isValidHostId(envHost)
        {
            return envHost
        }
        let defaults = UserDefaults.standard
        if let existing = defaults.string(forKey: hostIdDefaultsKey)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !existing.isEmpty,
           isValidHostId(existing)
        {
            return existing
        }
        let created = "urn:uuid:\(UUID().uuidString.lowercased())"
        defaults.set(created, forKey: hostIdDefaultsKey)
        return created
    }

    public static var openAISIWCDefault: OAuthProviderConfig {
        let savedClientId = (try? KeychainSecretsStore.shared.get(.openAIClientId))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let envClientId = ProcessInfo.processInfo.environment["OPENAI_SIWC_CLIENT_ID"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedClientId: String = {
            if let envClientId, !envClientId.isEmpty, envClientId != dynamicRegistrationClientId {
                return envClientId
            }
            if let savedClientId, !savedClientId.isEmpty, savedClientId != dynamicRegistrationClientId {
                return savedClientId
            }
            return dynamicRegistrationClientId
        }()

        return OAuthProviderConfig(
            authorizationEndpoint: URL(string: "https://auth.openai.com/api/accounts/authorize")!,
            tokenEndpoint: URL(string: "https://auth.openai.com/api/accounts/oauth/token")!,
            clientId: resolvedClientId,
            resource: "https://api.openai.com/v1",
            agentNameHint: "OpenSkydive",
            extAgentHostId: stableExtAgentHostId(),
            scopes: [
                "openid",
                "profile",
                "email",
                "offline_access",
                "resource.invoke",
                "chatgpt.tokens.use.direct"
            ],
            callbackPath: "/auth/callback",
            preferredPort: 1455
        )
    }
}

public struct OAuthCallbackResult: Sendable {
    public let authorizationCode: String
    public let state: String
    public let codeVerifier: String
    public let redirectURI: String
    public let issuedClientId: String?
}

public struct OAuthTokenResponse: Codable, Sendable {
    public let accessToken: String
    public let refreshToken: String?
    public let tokenType: String?
    public let expiresIn: Int?

    private enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case tokenType = "token_type"
        case expiresIn = "expires_in"
    }
}

public enum LoopbackOAuthError: LocalizedError {
    case listenerStartFailed(String)
    case invalidAuthorizationURL
    case stateMismatch
    case missingAuthorizationCode(String?)
    case missingIssuedClientId
    case timedOut
    case cancelled
    case tokenExchangeFailed(Int, String)

    public var errorDescription: String? {
        switch self {
        case let .listenerStartFailed(reason):
            return "Could not bind loopback OAuth listener on 127.0.0.1: \(reason)"
        case .invalidAuthorizationURL:
            return "Could not construct OAuth authorization URL."
        case .stateMismatch:
            return "OAuth state mismatch; possible CSRF attempt."
        case let .missingAuthorizationCode(detail):
            return "OAuth callback did not contain an authorization code (\(detail ?? "unknown error"))."
        case .missingIssuedClientId:
            return "OpenAI dynamic registration did not return an issued client_id. Please try signing in again."
        case .timedOut:
            return "Timed out waiting for OAuth callback on 127.0.0.1."
        case .cancelled:
            return "OAuth sign-in was cancelled."
        case let .tokenExchangeFailed(statusCode, body):
            return "Token exchange failed with HTTP \(statusCode): \(body)"
        }
    }
}

public final class LoopbackPKCEOAuthHelper: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.openskydive.oauth.loopback")
    private var listener: NWListener?

    public init() {}

    public static func generateCodeVerifier() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return base64URLEncode(Data(bytes))
    }

    public static func generateCodeChallenge(from verifier: String) -> String {
        let digest = SHA256.hash(data: Data(verifier.utf8))
        return base64URLEncode(Data(digest))
    }

    public static func generateState() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return base64URLEncode(Data(bytes))
    }

    private static let rfc3986Unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    private static func percentEncodeRFC3986(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: rfc3986Unreserved) ?? value
    }

    private static func encodedQueryString(_ pairs: [(String, String)]) -> String {
        pairs.map { "\(percentEncodeRFC3986($0.0))=\(percentEncodeRFC3986($0.1))" }
            .joined(separator: "&")
    }

    private static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public func cancel() {
        queue.async { [weak self] in
            self?.listener?.cancel()
        }
    }

    /// Starts a 127.0.0.1-only loopback listener, launches the system browser with PKCE S256 parameters,
    /// and awaits the authorization code callback.
    public func authorize(
        config: OAuthProviderConfig = .openAISIWCDefault,
        timeoutSeconds: TimeInterval = 180
    ) async throws -> OAuthCallbackResult {
        let codeVerifier = Self.generateCodeVerifier()
        let codeChallenge = Self.generateCodeChallenge(from: codeVerifier)
        let expectedState = Self.generateState()

        return try await withCheckedThrowingContinuation { continuation in
            let lock = NSLock()
            var didResume = false

            let finish: (Result<OAuthCallbackResult, Error>) -> Void = { [weak self] result in
                lock.lock()
                guard !didResume else {
                    lock.unlock()
                    return
                }
                didResume = true
                lock.unlock()

                self?.queue.async { [weak self] in
                    self?.listener?.stateUpdateHandler = nil
                    self?.listener?.newConnectionHandler = nil
                    self?.listener?.cancel()
                    self?.listener = nil
                }
                continuation.resume(with: result)
            }

            let initialPort = NWEndpoint.Port(rawValue: config.preferredPort) ?? .any
            self.queue.async { [weak self] in
                guard let self else {
                    finish(.failure(LoopbackOAuthError.cancelled))
                    return
                }
                self.startLoopbackListener(
                    port: initialPort,
                    canRetryEphemeral: initialPort != .any,
                    config: config,
                    expectedState: expectedState,
                    codeChallenge: codeChallenge,
                    codeVerifier: codeVerifier,
                    onFinish: finish
                )
            }

            self.queue.asyncAfter(deadline: .now() + timeoutSeconds) {
                finish(.failure(LoopbackOAuthError.timedOut))
            }
        }
    }

    private func startLoopbackListener(
        port: NWEndpoint.Port,
        canRetryEphemeral: Bool,
        config: OAuthProviderConfig,
        expectedState: String,
        codeChallenge: String,
        codeVerifier: String,
        onFinish: @escaping (Result<OAuthCallbackResult, Error>) -> Void
    ) {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: .ipv4(.loopback),
            port: port
        )

        let activeListener: NWListener
        do {
            activeListener = try NWListener(using: params)
        } catch {
            if canRetryEphemeral && port != .any {
                startLoopbackListener(
                    port: .any,
                    canRetryEphemeral: false,
                    config: config,
                    expectedState: expectedState,
                    codeChallenge: codeChallenge,
                    codeVerifier: codeVerifier,
                    onFinish: onFinish
                )
            } else {
                onFinish(.failure(LoopbackOAuthError.listenerStartFailed(error.localizedDescription)))
            }
            return
        }

        self.listener?.stateUpdateHandler = nil
        self.listener?.newConnectionHandler = nil
        self.listener?.cancel()
        self.listener = activeListener

        var boundRedirectURI = ""

        activeListener.stateUpdateHandler = { [weak self, weak activeListener] state in
            guard let self, let activeListener, self.listener === activeListener else { return }
            switch state {
            case .ready:
                guard let boundPort = activeListener.port?.rawValue else {
                    onFinish(.failure(LoopbackOAuthError.listenerStartFailed("No bound port")))
                    return
                }
                let redirectURI = "http://127.0.0.1:\(boundPort)\(config.callbackPath)"
                boundRedirectURI = redirectURI

                let nonce = Self.generateState()
                var queryPairs: [(String, String)] = [
                    ("response_type", "code"),
                    ("client_id", config.clientId),
                    ("ext_agent_host_id", config.extAgentHostId),
                    ("redirect_uri", redirectURI),
                    ("scope", config.scopes.joined(separator: " ")),
                    ("resource", config.resource),
                    ("state", expectedState),
                    ("nonce", nonce),
                    ("code_challenge", codeChallenge),
                    ("code_challenge_method", "S256")
                ]
                // Per OpenAI SIWC spec: send `agent_name_hint` only on initial dynamic registration.
                if config.clientId == OAuthProviderConfig.dynamicRegistrationClientId {
                    queryPairs.append(("agent_name_hint", config.agentNameHint))
                }

                var components = URLComponents(url: config.authorizationEndpoint, resolvingAgainstBaseURL: false)
                components?.percentEncodedQuery = Self.encodedQueryString(queryPairs)
                guard let authURL = components?.url else {
                    onFinish(.failure(LoopbackOAuthError.invalidAuthorizationURL))
                    return
                }
                DispatchQueue.main.async {
                    NSWorkspace.shared.open(authURL)
                }

            case let .failed(error):
                // NWListener reports EADDRINUSE asynchronously on start via `.failed`; retry on ephemeral `.any` port.
                if canRetryEphemeral && port != .any {
                    activeListener.stateUpdateHandler = nil
                    activeListener.newConnectionHandler = nil
                    activeListener.cancel()
                    self.startLoopbackListener(
                        port: .any,
                        canRetryEphemeral: false,
                        config: config,
                        expectedState: expectedState,
                        codeChallenge: codeChallenge,
                        codeVerifier: codeVerifier,
                        onFinish: onFinish
                    )
                } else {
                    onFinish(.failure(LoopbackOAuthError.listenerStartFailed(error.localizedDescription)))
                }

            case .cancelled:
                onFinish(.failure(LoopbackOAuthError.cancelled))

            default:
                break
            }
        }

        activeListener.newConnectionHandler = { [weak self, weak activeListener] connection in
            guard let self, let activeListener, self.listener === activeListener else {
                connection.cancel()
                return
            }
            connection.start(queue: self.queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
                guard let data, let requestText = String(data: data, encoding: .utf8) else {
                    connection.cancel()
                    return
                }

                let firstLine = requestText.components(separatedBy: "\r\n").first ?? ""
                let parts = firstLine.split(separator: " ")
                guard parts.count >= 2 else {
                    connection.cancel()
                    return
                }

                let requestTarget = String(parts[1])
                guard let components = URLComponents(string: "http://127.0.0.1\(requestTarget)"),
                      components.path == config.callbackPath else {
                    Self.sendHTTPResponse(
                        on: connection,
                        status: "404 Not Found",
                        body: "<html><body><h3>Not Found</h3></body></html>"
                    )
                    return
                }

                let queryItems = components.queryItems ?? []
                let returnedState = queryItems.first(where: { $0.name == "state" })?.value
                let code = queryItems.first(where: { $0.name == "code" })?.value
                let returnedClientId = queryItems.first(where: { $0.name == "client_id" })?.value
                let oauthError = queryItems.first(where: { $0.name == "error" })?.value

                guard returnedState == expectedState else {
                    Self.sendHTTPResponse(
                        on: connection,
                        status: "400 Bad Request",
                        body: "<html><body><h3>OpenSkydive sign-in failed: state mismatch.</h3></body></html>"
                    )
                    onFinish(.failure(LoopbackOAuthError.stateMismatch))
                    return
                }

                guard let code, !code.isEmpty else {
                    Self.sendHTTPResponse(
                        on: connection,
                        status: "400 Bad Request",
                        body: "<html><body><h3>OpenSkydive sign-in failed: \(oauthError ?? "missing code").</h3></body></html>"
                    )
                    onFinish(.failure(LoopbackOAuthError.missingAuthorizationCode(oauthError)))
                    return
                }

                let resolvedClientId: String? = {
                    if let returnedClientId, !returnedClientId.isEmpty {
                        return returnedClientId
                    }
                    return config.clientId == OAuthProviderConfig.dynamicRegistrationClientId ? nil : config.clientId
                }()

                if config.clientId == OAuthProviderConfig.dynamicRegistrationClientId {
                    guard let resolvedClientId, resolvedClientId != OAuthProviderConfig.dynamicRegistrationClientId else {
                        Self.sendHTTPResponse(
                            on: connection,
                            status: "400 Bad Request",
                            body: "<html><body><h3>OpenSkydive sign-in failed: missing issued client_id.</h3></body></html>"
                        )
                        onFinish(.failure(LoopbackOAuthError.missingIssuedClientId))
                        return
                    }
                }

                Self.sendHTTPResponse(
                    on: connection,
                    status: "200 OK",
                    body: """
                    <!doctype html>
                    <html><body style="font-family:-apple-system,sans-serif;padding:32px;">
                    <h2>OpenSkydive Connected</h2>
                    <p>Authorization succeeded. You can close this browser tab and return to OpenSkydive.</p>
                    </body></html>
                    """
                )

                onFinish(.success(OAuthCallbackResult(
                    authorizationCode: code,
                    state: expectedState,
                    codeVerifier: codeVerifier,
                    redirectURI: boundRedirectURI,
                    issuedClientId: resolvedClientId
                )))
            }
        }

        activeListener.start(queue: queue)
    }

    public func exchangeAndStoreOpenAITokens(
        callback: OAuthCallbackResult,
        config: OAuthProviderConfig = .openAISIWCDefault,
        store: KeychainSecretsStore = .shared
    ) async throws -> OAuthTokenResponse {
        let exchangeClientId = callback.issuedClientId ?? config.clientId
        guard !exchangeClientId.isEmpty,
              exchangeClientId != OAuthProviderConfig.dynamicRegistrationClientId
        else {
            throw LoopbackOAuthError.missingIssuedClientId
        }

        var request = URLRequest(url: config.tokenEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")

        let formBody = Self.encodedQueryString([
            ("grant_type", "authorization_code"),
            ("client_id", exchangeClientId),
            ("code", callback.authorizationCode),
            ("redirect_uri", callback.redirectURI),
            ("code_verifier", callback.codeVerifier),
            ("resource", config.resource)
        ])
        request.httpBody = formBody.data(using: .utf8)

        let (data, response) = try await URLSession.shared.data(for: request)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? -1
        guard (200 ..< 300).contains(statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw LoopbackOAuthError.tokenExchangeFailed(statusCode, body)
        }

        let tokens = try JSONDecoder().decode(OAuthTokenResponse.self, from: data)
        try store.set(exchangeClientId, for: .openAIClientId)
        try store.set(tokens.accessToken, for: .openAIAccessToken)
        if let refreshToken = tokens.refreshToken, !refreshToken.isEmpty {
            try store.set(refreshToken, for: .openAIRefreshToken)
        }
        return tokens
    }

    private static func sendHTTPResponse(on connection: NWConnection, status: String, body: String) {
        let bodyData = Data(body.utf8)
        let headers = [
            "HTTP/1.1 \(status)",
            "Content-Type: text/html; charset=utf-8",
            "Content-Length: \(bodyData.count)",
            "Connection: close",
            "",
            ""
        ].joined(separator: "\r\n")

        var payload = Data(headers.utf8)
        payload.append(bodyData)

        connection.send(content: payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }
}
