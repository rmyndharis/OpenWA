<?php

declare(strict_types=1);

namespace OpenWA\Http;

use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Exception\ConnectTimeoutException;
use GuzzleHttp\Exception\NetworkTimeoutException;
use GuzzleHttp\Exception\RequestException;
use GuzzleHttp\Exception\ResponseException;
use GuzzleHttp\Exception\ResponseTimeoutException;
use GuzzleHttp\Exception\TransferException;
use GuzzleHttp\Psr7\Request;
use OpenWA\Exceptions\OpenWAApiException;
use OpenWA\Exceptions\OpenWAException;
use OpenWA\Exceptions\OpenWATimeoutException;
use Psr\Http\Message\ResponseInterface;

/**
 * Injectable HTTP transport for the OpenWA SDK.
 *
 * The client never builds a bare Guzzle client with a hard-coded handler.
 * Instead it accepts an optional Guzzle {@see ClientInterface} (defaulting to a
 * new Guzzle client), and for testing a Guzzle {@see \GuzzleHttp\Handler\MockHandler}
 * is injected via the ``httpClient`` option — no global monkey-patching.
 */
class HttpExecutor
{
    /**
     * The API keys and default header values of the executors, outside their property tables: print_r,
     * var_dump, var_export, an (array) cast and a framework's dumper all read properties, and both are
     * bearer-equivalent (a header often carries the credential of a proxy in front of the gateway).
     *
     * @var \WeakMap<HttpExecutor,array{apiKey:string,headers:array<string,string|list<string>>}>|null
     */
    private static ?\WeakMap $secrets = null;

    private ClientInterface $http;
    private float $timeout;
    private string $baseUrl;
    /** @var list<string> Only the names: see $secrets for the values. */
    private array $headerNames;

    /**
     * @param array<string,scalar|null|non-empty-array<array-key,scalar|null>> $defaultHeaders Applied UNDER the auth/JSON headers
     *                                             (which always win), on every request.
     */
    public function __construct(
        string $baseUrl,
        #[\SensitiveParameter] string $apiKey,
        float $timeout = 30.0,
        ?ClientInterface $httpClient = null,
        #[\SensitiveParameter] array $defaultHeaders = []
    ) {
        try {
            $timeout = self::normalizeTimeout($timeout);
            self::checkDefaultHeaders($defaultHeaders);
            $defaultHeaders = array_map(
                static fn ($value) => is_array($value) ? array_map('strval', array_values($value)) : (string) $value,
                $defaultHeaders
            );
            $this->timeout = $timeout;
            self::$secrets ??= new \WeakMap();
            self::$secrets[$this] = ['apiKey' => $apiKey, 'headers' => $defaultHeaders];
            $this->baseUrl = rtrim($baseUrl, '/');
            $this->headerNames = array_map('strval', array_keys($defaultHeaders));
            // Auth/JSON headers are applied per-request (in request()). Request URLs
            // are built absolute (baseUrl . path) so a base path prefix (e.g. /v1
            // behind a reverse proxy) is preserved; base_uri is intentionally unset,
            // because an absolute request path would otherwise replace it.
            $this->http = $httpClient ?? new \GuzzleHttp\Client([
                'timeout' => $timeout,
            ]);
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /**
     * Validate and normalize a timeout in seconds: reject negative values, NaN, and non-numbers;
     * normalize INF (and -0.0) to 0.0 (Guzzle's "no timeout").
     *
     * @throws OpenWAException
     */
    public static function normalizeTimeout(mixed $timeout): float
    {
        if (!is_int($timeout) && !is_float($timeout)) {
            throw new OpenWAException('OpenWA Client: timeout must be a non-negative number of seconds');
        }
        $value = (float) $timeout;
        if (is_nan($value) || $value < 0.0) {
            throw new OpenWAException('OpenWA Client: timeout must be a non-negative number of seconds');
        }
        if (is_infinite($value)) {
            return 0.0;
        }
        return $value === 0.0 ? 0.0 : $value;
    }

    /**
     * Refuse a default header the HTTP stack would refuse, naming the header and never its value: the
     * stack's own message quotes the value, which would put a proxy credential in the application's log.
     * Public so that the client can run it before it builds an executor, whose constructor frame holds the
     * key and, before PHP 8.2, shows its first characters in a trace.
     *
     * A number, a boolean or null is sent as its text and a non-empty list as several values.
     *
     * @param array<mixed> $headers
     *
     * @throws OpenWAException
     */
    public static function checkDefaultHeaders(#[\SensitiveParameter] array $headers): void
    {
        try {
            foreach ($headers as $name => $value) {
                if (!is_string($name) || preg_match('/\A[!#$%&\'*+\-.^_`|~0-9A-Za-z]+\z/', $name) !== 1) {
                    throw new OpenWAException(
                        'OpenWA Client: defaultHeaders has a header name that is not a valid HTTP token'
                    );
                }
                if ($value === []) {
                    throw new OpenWAException(sprintf('OpenWA Client: defaultHeaders value for "%s" must be text or a non-empty list', $name));
                }
                foreach (is_array($value) ? $value : [$value] as $each) {
                    if (is_scalar($each) || $each === null) {
                        if (preg_match('/\A[\t\x20-\x7e]*\z/', (string) $each) === 1) {
                            continue;
                        }
                        $reason = 'must be text without control or non-ASCII characters; check for a stray newline';
                    } else {
                        $reason = 'must be text';
                    }
                    throw new OpenWAException(sprintf('OpenWA Client: defaultHeaders value for "%s" %s', $name, $reason));
                }
            }
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /**
     * Drop call arguments from every trace frame of an exception and its previous chain while
     * preserving frame locations and callers.
     *
     * @internal Used by the SDK entry points; not part of the public API.
     */
    public static function withoutTraceArgs(#[\SensitiveParameter] \Throwable $e): \Throwable
    {
        $visited = [];
        $curr = $e;
        while ($curr !== null) {
            $id = spl_object_id($curr);
            if (isset($visited[$id])) {
                break;
            }
            $visited[$id] = true;
            $base = $curr instanceof \Exception
                ? \Exception::class
                : ($curr instanceof \Error ? \Error::class : null);
            if ($base !== null) {
                try {
                    $prop = new \ReflectionProperty($base, 'trace');
                    $prop->setValue(
                        $curr,
                        array_map(
                            static fn (array $frame): array => array_diff_key($frame, ['args' => true]),
                            $curr->getTrace()
                        )
                    );
                } catch (\Throwable) {
                    // Leave the trace alone if a runtime or subclass prevents updating it.
                }
            }
            $curr = $curr->getPrevious();
        }
        return $e;
    }

    /**
     * What print_r and var_dump show of the executor, and so of every client and resource that holds it.
     * The key and the header values are not among the properties at all (see $secrets), so no dump,
     * export or cast can reach them.
     *
     * @return array<string,mixed>
     */
    public function __debugInfo(): array
    {
        return [
            'baseUrl' => $this->baseUrl,
            'timeout' => $this->timeout,
            'apiKey' => '[redacted]',
            'defaultHeaders' => $this->headerNames,
        ];
    }

    /** A copy would have no key, since the key belongs to the object it was given to. */
    private function __clone()
    {
    }

    /**
     * Percent-encode a single path segment (e.g. a chat/message id) so a value
     * containing /, # or ? can't break out of its path position. WhatsApp-id
     * characters that are already path-safe (@, :, +) are kept readable.
     *
     * An empty, "." or ".." segment is refused: the HTTP stack resolves dot
     * segments before sending, so such an id would reach the parent resource
     * instead of the intended one.
     *
     * @throws \InvalidArgumentException For an empty, "." or ".." segment.
     */
    public function encodeSegment(string $segment): string
    {
        try {
            if ($segment === '' || $segment === '.' || $segment === '..') {
                throw new \InvalidArgumentException(sprintf('OpenWA: empty or dot path segment "%s"', $segment));
            }
            return str_replace(['%40', '%3A', '%2B'], ['@', ':', '+'], rawurlencode($segment));
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /**
     * Re-index the named list fields of a body that the caller may have built with array_filter() or
     * array_unique(): json_encode writes an array whose keys are not 0 to n-1 as an object, which the gateway
     * refuses where it takes a list. A field that is absent, null or not an array is left alone, and the caller's
     * array is never modified, not even a list in it that the caller holds by reference.
     *
     * @internal Used by the resource classes; not part of the public API.
     *
     * @param array<string,mixed> $body
     * @return array<string,mixed>
     */
    public static function lists(array $body, string ...$keys): array
    {
        foreach ($keys as $key) {
            if (isset($body[$key]) && is_array($body[$key])) {
                // A new array: assigning into $body would write through a reference the caller holds.
                $body = array_replace($body, [$key => array_values($body[$key])]);
            }
        }
        return $body;
    }

    /**
     * Perform one request and return the decoded JSON body (or null for 204).
     *
     * @param string               $method  HTTP method.
     * @param string               $path    Path beginning with /, e.g. /api/sessions.
     * @param array<string,mixed>  $query   Query parameters (null values skipped).
     * @param mixed|null           $body    JSON-serializable request body.
     *
     * @param bool                 $allowText Return a 2xx body that is not JSON as its text. Off for the typed
     *                                        resources, whose callers expect an array: they get an exception that
     *                                        names the request, not a TypeError from the return type.
     *
     * @return mixed Decoded JSON, or null for empty/204 responses.
     *
     * @throws OpenWAApiException  On any non-2xx response (typed subclass).
     * @throws OpenWATimeoutException On timeout.
     * @throws OpenWAException On a 2xx body that is not JSON, unless $allowText.
     */
    public function request(
        string $method,
        string $path,
        #[\SensitiveParameter] array $query = [],
        mixed $body = null,
        ?string $idempotencyKey = null,
        bool $allowText = false
    ): mixed {
        try {
            $response = $this->send($method, $path, $query, $body, $idempotencyKey);

            $text = (string) $response->getBody();
            if ($response->getStatusCode() === 204 || $text === '') {
                return null;
            }

            $decoded = json_decode($text, true);
            if ($decoded === null && json_last_error() !== JSON_ERROR_NONE) {
                if (!$allowText) {
                    throw new OpenWAException("OpenWA: non-JSON response for {$method} " . self::stripQueryAndFragment($path));
                }
                return $text;
            }
            return $decoded;
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /** @return array<mixed> */
    public function requestArray(
        string $method,
        string $path,
        #[\SensitiveParameter] array $query = [],
        mixed $body = null,
        ?string $idempotencyKey = null,
        bool $emptyOnNull = false
    ): array {
        try {
            $decoded = $this->request($method, $path, $query, $body, $idempotencyKey);
            if ($decoded === null) {
                if ($emptyOnNull) {
                    return [];
                }
                throw new OpenWAException("OpenWA: expected JSON object/array response for {$method} " . self::stripQueryAndFragment($path));
            }
            if (!is_array($decoded)) {
                throw new OpenWAException("OpenWA: expected JSON object/array response for {$method} " . self::stripQueryAndFragment($path));
            }
            return $decoded;
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /** @return array<mixed>|null */
    public function requestNullableArray(
        string $method,
        string $path,
        #[\SensitiveParameter] array $query = [],
        mixed $body = null,
        ?string $idempotencyKey = null
    ): ?array {
        try {
            $decoded = $this->request($method, $path, $query, $body, $idempotencyKey);
            if ($decoded === null) {
                return null;
            }
            if (!is_array($decoded)) {
                throw new OpenWAException("OpenWA: expected JSON object/array response for {$method} " . self::stripQueryAndFragment($path));
            }
            return $decoded;
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /**
     * Perform one request for a non-JSON (binary) 2xx body — e.g. stored
     * status media — and return it as ['data' => raw bytes, 'contentType' =>
     * ?string]. A 204/empty body yields empty data and a null content type.
     *
     * @param string              $method HTTP method.
     * @param string              $path   Path beginning with /.
     * @param array<string,mixed> $query  Query parameters (null values skipped).
     *
     * @return array{data: string, contentType: ?string}
     *
     * @throws OpenWAApiException  On any non-2xx response (typed subclass).
     * @throws OpenWATimeoutException On timeout.
     */
    public function requestBinary(string $method, string $path, #[\SensitiveParameter] array $query = []): array
    {
        try {
            $response = $this->send($method, $path, $query, null);
            if ($response->getStatusCode() === 204) {
                return ['data' => '', 'contentType' => null];
            }
            $contentType = $response->getHeaderLine('Content-Type');
            return ['data' => (string) $response->getBody(), 'contentType' => $contentType === '' ? null : $contentType];
        } catch (\Throwable $e) {
            throw self::withoutTraceArgs($e);
        }
    }

    /**
     * Shared transport for {@see request()} and {@see requestBinary()}:
     * builds options, performs the Guzzle call, and maps a non-2xx (including
     * an unfollowed 3xx) to a typed SDK exception.
     *
     * @param array<string,mixed> $query
     * @param mixed|null          $body
     */
    private function send(
        string $method,
        string $path,
        #[\SensitiveParameter] array $query,
        mixed $body,
        ?string $idempotencyKey = null
    ): ResponseInterface {
        // Guzzle 7 upper-cased the method itself; Guzzle 8 sends it as written, and the gateway refuses "get".
        $method = strtoupper($method);
        if ($idempotencyKey !== null && preg_match('/\A[\x21-\x7E]{1,255}\z/', $idempotencyKey) !== 1) {
            throw new \InvalidArgumentException('Idempotency-Key must contain 1-255 visible ASCII characters');
        }
        // The path is appended to the base URL, so one without a leading "/" could move the host
        // (".example.net/x", "@example.net/x") and send the API key there.
        if (!str_starts_with($path, '/')) {
            $safePath = str_contains($path, '://') ? self::redactUrl($path) : self::stripQueryAndFragment($path);
            throw new \InvalidArgumentException('OpenWA: path must begin with "/": ' . $safePath);
        }
        $rawPath = explode('#', explode('?', $path, 2)[0], 2)[0];
        // Decoded before it is split: a proxy that decodes %2F before it resolves dot segments reads an id sent as
        // "..%2Fx" as "../x" and sends the call to another route.
        foreach (explode('/', str_replace('\\', '/', rawurldecode($rawPath))) as $seg) {
            if ($seg === '.' || $seg === '..') {
                throw new \InvalidArgumentException('OpenWA: path must not contain a dot path segment: ' . self::stripQueryAndFragment($path));
            }
        }
        // Auth/JSON headers are applied per-request so they are correct whether
        // a default or injected client is used (and never leak Guzzle exceptions:
        // http_errors disabled so we translate status into typed SDK exceptions).
        $secrets = (self::$secrets ?? new \WeakMap())[$this] ?? ['apiKey' => '', 'headers' => []];
        $options = [
            'http_errors' => false,
            // These APIs consume the whole body, so read failures must occur inside the transport catch.
            'stream' => false,
            // Per-request options override injected Guzzle client defaults, so the SDK's configured
            // timeout is enforced consistently on both default and caller-supplied clients.
            'timeout' => $this->timeout,
            // Never auto-follow redirects: doing so would re-send the X-API-Key
            // header to the redirect target (potentially a different origin).
            'allow_redirects' => false,
            // Caller default headers first; auth/JSON win so they can't be clobbered. Header names are
            // case-insensitive and PSR-7 keeps every value, so a caller's copy in another case is dropped.
            'headers' => array_merge(array_filter(
                $secrets['headers'],
                fn ($name) => !in_array(strtolower((string) $name), ['x-api-key', 'content-type', 'accept'], true)
                    && ($idempotencyKey === null || strtolower((string) $name) !== 'idempotency-key'),
                ARRAY_FILTER_USE_KEY
            ), [
                'X-API-Key' => $secrets['apiKey'],
                'Content-Type' => 'application/json',
                'Accept' => 'application/json',
            ]),
        ];
        // Guzzle 8's stream handler also stops a connection that stays silent for 60 s (read_timeout, 0 disables
        // it), which would cut off a longer timeout or none. Guzzle 7 reads the option differently (0 and
        // fractions end reads at once), so only 8 is told; cURL handlers ignore it.
        if (ClientInterface::MAJOR_VERSION >= 8) {
            $options['read_timeout'] = $this->timeout;
        }
        if ($idempotencyKey !== null) {
            $options['headers']['Idempotency-Key'] = $idempotencyKey;
        }
        // Build query string, skipping null values (so absent optionals aren't sent). Guzzle's
        // 'query' option would replace a query already in a raw path, so extend the URL instead.
        $url = $this->baseUrl . $path;
        $query = array_map(
            static fn (mixed $v): mixed => is_bool($v) ? ($v ? 'true' : 'false') : $v,
            array_filter($query, static fn (mixed $v): bool => $v !== null),
        );
        if ($query !== []) {
            $parts = explode('#', $url, 2);
            $url = $parts[0] . (str_contains($parts[0], '?') ? '&' : '?') . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
            if (isset($parts[1])) {
                $url .= '#' . $parts[1];
            }
        }
        if ($body !== null) {
            // json_encode writes an empty array as [], and every JSON body the gateway takes is an object.
            $options['json'] = $body === [] ? new \stdClass() : $body;
        }

        $started = hrtime(true);
        try {
            $response = $this->http->request($method, $url, $options);
        } catch (ConnectTimeoutException | NetworkTimeoutException | ResponseTimeoutException $e) {
            throw new OpenWATimeoutException($this->timeout);
        } catch (ConnectException $e) {
            // Guzzle 7 exposes cURL errno 28 in the context; custom transports may only supply a message.
            $errno = null;
            if (self::isPublicMethod($e, 'getHandlerContext')) {
                try {
                    $ctx = $e->getHandlerContext();
                    if (is_array($ctx)) {
                        $errno = $ctx['errno'] ?? null;
                    }
                } catch (\Throwable) {
                    $errno = null;
                }
            }
            $isTimeout = $errno === 28 || str_contains($e->getMessage(), 'timed out');
            if ($isTimeout || $this->failedAfterTimeout($e, $started)) {
                throw new OpenWATimeoutException($this->timeout);
            }
            throw $this->sanitizeConnectException($e, $url);
        } catch (RequestException $e) {
            if ($this->failedAfterTimeout($e, $started)) {
                throw new OpenWATimeoutException($this->timeout);
            }
            throw $this->sanitizeRequestException($e, $url);
        } catch (TransferException $e) {
            if ($this->failedAfterTimeout($e, $started)) {
                throw new OpenWATimeoutException($this->timeout);
            }
            throw $this->sanitizeTransferException($e, $url);
        } catch (\GuzzleHttp\Psr7\Exception\MalformedUriException $e) {
            $cleanMessage = self::redactMessageUrls($e->getMessage(), $url);
            if ($cleanMessage === $e->getMessage() && !self::hasDirtyPreviousChain($e, $url)) {
                throw $e;
            }
            throw new \GuzzleHttp\Psr7\Exception\MalformedUriException($cleanMessage, (int) $e->getCode(), null);
        } catch (\GuzzleHttp\Exception\InvalidArgumentException $e) {
            $cleanMessage = self::redactMessageUrls($e->getMessage(), $url);
            if ($cleanMessage === $e->getMessage() && !self::hasDirtyPreviousChain($e, $url)) {
                throw $e;
            }
            throw new \GuzzleHttp\Exception\InvalidArgumentException($cleanMessage, (int) $e->getCode(), null);
        }

        $status = $response->getStatusCode();
        // Treat any non-2xx as an error, including 3xx: redirects are deliberately not followed (so
        // the API key is never re-sent to the target), making an unfollowed 3xx unusable rather than
        // a success.
        if ($status < 200 || $status >= 300) {
            throw $this->buildApiException($response, $method, self::stripQueryAndFragment($path));
        }
        // Guzzle 7's stream handler returns a body cut before its Content-Length as if it were whole, where cURL
        // and Guzzle 8 raise a TransferException, so raise one too. A HEAD or 204 answer carries no body; every
        // handler drops the Content-Length of a body it decoded (gzip), so that one is not compared either.
        $declared = $response->getHeaderLine('Content-Length');
        $size = $response->getBody()->getSize();
        if ($method !== 'HEAD' && $status !== 204 && $size !== null && preg_match('/\A\d+\z/', $declared) === 1
            && $size < (int) $declared) {
            throw new RequestException(
                sprintf('OpenWA: %s %s: the response ended after %d of %s bytes', $method, self::stripQueryAndFragment($path), $size, $declared),
                new Request($method, self::redactUrl($url))
            );
        }
        return $response;
    }

    private const MAX_HANDLER_CONTEXT_DEPTH = 16;

    /**
     * Strip userinfo from a leading protocol-relative "//" and after every "://"
     * in a query/fragment-stripped URL in O(n) time.
     */
    private static function stripAuthorityUserinfo(string $cleaned): string
    {
        $hasLeadingProtoRel = str_starts_with($cleaned, '//');
        $sep = $hasLeadingProtoRel ? false : strpos($cleaned, '://');
        if (!$hasLeadingProtoRel && $sep === false) {
            return $cleaned;
        }
        $out = '';
        $emitted = 0;
        $len = strlen($cleaned);
        $rawStart = $hasLeadingProtoRel ? 2 : $sep + 3;
        while (true) {
            $authStart = $rawStart;
            while ($authStart < $len && $cleaned[$authStart] === '/') {
                $authStart++;
            }
            $p = $authStart;
            $lastAt = -1;
            while ($p < $len) {
                if ($cleaned[$p] === ':' && $p + 2 < $len && $cleaned[$p + 1] === '/' && $cleaned[$p + 2] === '/') {
                    $p += 3;
                    continue;
                }
                $ch = $cleaned[$p];
                if ($ch === '@') {
                    $lastAt = $p;
                } elseif ($ch === '/') {
                    break;
                }
                $p++;
            }
            if ($lastAt >= $authStart) {
                $out .= substr($cleaned, $emitted, $authStart - $emitted);
                $emitted = $lastAt + 1;
            }
            $nextSep = $p < $len ? strpos($cleaned, '://', $p) : false;
            if ($nextSep === false) {
                break;
            }
            $rawStart = $nextSep + 3;
        }
        return $emitted === 0 ? $cleaned : $out . substr($cleaned, $emitted);
    }

    /**
     * Strip credentials, query string, and fragment from a URL before including it in exceptions.
     */
    private static function redactUrl(#[\SensitiveParameter] string $url): string
    {
        if ($url === '') {
            return '';
        }
        return self::stripAuthorityUserinfo(self::stripQueryAndFragment($url));
    }

    private static function stripQueryAndFragment(string $path): string
    {
        $pos = strcspn($path, '?#');
        return substr($path, 0, $pos);
    }

    private static function isAsciiAlphaByte(int $o): bool
    {
        return ($o >= 65 && $o <= 90) || ($o >= 97 && $o <= 122);
    }

    private static function isSchemeChar(string $ch): bool
    {
        $o = ord($ch);
        return self::isAsciiAlphaByte($o) || ($o >= 48 && $o <= 57) || $ch === '+' || $ch === '-' || $ch === '.';
    }

    private static function isHardUrlDelimiter(string $ch): bool
    {
        return ord($ch) <= 0x20
            || $ch === '"'
            || $ch === '<'
            || $ch === '>';
    }

    private static function isUrlDelimiter(string $ch): bool
    {
        return self::isHardUrlDelimiter($ch)
            || $ch === '\''
            || $ch === '('
            || $ch === ')';
    }

    private static function isAdjacentUrlBoundary(string $ch): bool
    {
        return $ch === '/'
            || $ch === ','
            || $ch === ';'
            || $ch === '['
            || $ch === ']'
            || $ch === '{'
            || $ch === '}';
    }

    private static function hasUrlDelimiter(string $value): bool
    {
        $len = strlen($value);
        for ($i = 0; $i < $len; $i++) {
            if (self::isUrlDelimiter($value[$i])) {
                return true;
            }
        }
        return false;
    }

    private static function startsWithUrlScheme(string $value): bool
    {
        if (str_starts_with($value, '://') || str_starts_with($value, '//')) {
            return true;
        }
        $sep = strpos($value, '://');
        if ($sep === false || $sep <= 0 || !self::isAsciiAlphaByte(ord($value[0]))) {
            return false;
        }
        for ($i = 1; $i < $sep; $i++) {
            if (!self::isSchemeChar($value[$i])) {
                return false;
            }
        }
        return true;
    }

    private static function isQueryTailStop(string $s, int $i, int $len): bool
    {
        $ch = $s[$i];
        if ($ch !== ':' && $ch !== ',' && $ch !== ';' && $ch !== '`') {
            return false;
        }
        return $i + 1 >= $len || self::isHardUrlDelimiter($s[$i + 1]);
    }

    private static function advanceRawUrlQueryEnd(string $message, int $start, string $openWrapper): int
    {
        $end = $start;
        $parenDepth = 0;
        $len = strlen($message);
        while ($end < $len) {
            $ch = $message[$end];
            if (self::isUrlDelimiter($ch)) {
                if (self::isHardUrlDelimiter($ch)) {
                    break;
                }
                if ($ch === '\'' && $openWrapper === '\'') {
                    break;
                }
                if ($ch === ')' && $openWrapper === '(' && $parenDepth === 0) {
                    break;
                }
                if ($ch === '(') {
                    $parenDepth++;
                } elseif ($ch === ')' && $parenDepth > 0) {
                    $parenDepth--;
                }
                $end++;
                continue;
            }
            if (self::isQueryTailStop($message, $end, $len)) {
                break;
            }
            $end++;
        }
        return $end;
    }

    private static function isRawUrlSubpathStop(string $ch, bool $stopOnSingleQuote): bool
    {
        return ord($ch) <= 0x20
            || $ch === '"'
            || $ch === ','
            || $ch === ';'
            || $ch === '<'
            || $ch === '>'
            || ($stopOnSingleQuote && $ch === '\'');
    }

    private static function replaceRawUrl(string $message, string $rawUrl, string $cleanRaw): string
    {
        $idx = strpos($message, $rawUrl);
        if ($idx === false) {
            return $message;
        }
        $rawHasQF = str_contains($rawUrl, '?') || str_contains($rawUrl, '#');
        $rawHasDelim = self::hasUrlDelimiter($rawUrl);
        $len = strlen($message);
        $rawLen = strlen($rawUrl);
        $out = '';
        $pos = 0;
        while ($idx !== false) {
            $openWrapper = ($idx > 0 && ($message[$idx - 1] === '(' || $message[$idx - 1] === '\''))
                ? $message[$idx - 1]
                : '';
            $end = $idx + $rawLen;
            $nextIdx = false;
            $hasNextIdx = false;
            if ($rawHasQF) {
                $end = self::advanceRawUrlQueryEnd($message, $end, $openWrapper);
                $out .= substr($message, $pos, $idx - $pos) . $cleanRaw;
                $pos = $end;
            } elseif ($end < $len && ($message[$end] === '?' || $message[$end] === '#')) {
                $end = self::advanceRawUrlQueryEnd($message, $end, $openWrapper);
                $out .= substr($message, $pos, $idx - $pos) . $cleanRaw;
                $pos = $end;
            } elseif ($rawHasDelim) {
                $stopOnSingleQuote = $idx > 0 && $message[$idx - 1] === '\'';
                $scanLimit = $len;
                if ($end < $len) {
                    $nextIdx = strpos($message, $rawUrl, $end);
                    if ($nextIdx !== false) {
                        $scanLimit = $nextIdx;
                    }
                    $hasNextIdx = true;
                }
                $p = $end;
                $qf = -1;
                while ($p < $scanLimit) {
                    $c = $message[$p];
                    if ($c === '?' || $c === '#') {
                        $qf = $p;
                        break;
                    }
                    if (
                        self::isRawUrlSubpathStop($c, $stopOnSingleQuote)
                        || ($c === ':' && $p + 2 < $len && $message[$p + 1] === '/' && $message[$p + 2] === '/')
                    ) {
                        break;
                    }
                    $p++;
                }
                if ($qf !== -1) {
                    $qEnd = self::advanceRawUrlQueryEnd($message, $qf, $openWrapper);
                    $out .= substr($message, $pos, $idx - $pos) . $cleanRaw . substr($message, $end, $qf - $end);
                    $pos = $qEnd;
                } else {
                    $out .= substr($message, $pos, $idx - $pos) . $cleanRaw;
                    $pos = $end;
                }
            } else {
                $out .= substr($message, $pos, $idx - $pos) . $cleanRaw;
                $pos = $end;
            }
            if ($pos >= $len) {
                break;
            }
            if ($hasNextIdx) {
                if ($nextIdx === false) {
                    break;
                }
                if ($nextIdx >= $pos) {
                    $idx = $nextIdx;
                    continue;
                }
            }
            $idx = strpos($message, $rawUrl, $pos);
        }
        return $out . substr($message, $pos);
    }

    private const MAX_REDACTION_UNITS = 65536;

    private static function capRedactionInput(string $s): string
    {
        $len = strlen($s);
        if ($len <= self::MAX_REDACTION_UNITS) {
            return $s;
        }
        $cut = 0;
        for ($i = self::MAX_REDACTION_UNITS - 1; $i >= 0; $i--) {
            if (self::isHardUrlDelimiter($s[$i])) {
                $cut = $i + 1;
                break;
            }
        }
        return substr($s, 0, $cut) . ' [truncated ' . ($len - $cut) . ' bytes]';
    }

    /**
     * @param array{
     *     s: string,
     *     len: int,
     *     sepFrom: int,
     *     sepAt: int,
     *     runFrom: int,
     *     runEnd: int,
     *     atBelow: array<int, int>,
     *     parenTo: array<int, int>,
     *     steps: int
     * } $sc
     */
    private static function scanSchemeSep(array &$sc, int $from): int
    {
        if ($from >= $sc['len']) {
            return -1;
        }
        if ($sc['sepFrom'] >= 0 && $from >= $sc['sepFrom'] && ($sc['sepAt'] < 0 || $from <= $sc['sepAt'])) {
            $sc['steps']++;
            return $sc['sepAt'];
        }
        $pos = strpos($sc['s'], '://', $from);
        $sc['sepFrom'] = $from;
        if ($pos === false) {
            $sc['sepAt'] = -1;
            $sc['steps'] += $sc['len'] - $from;
            return -1;
        }
        $sc['sepAt'] = $pos;
        $sc['steps'] += $pos - $from + 3;
        return $pos;
    }

    /**
     * Assumes parenDepth === 0 at entry: redactMessageUrls calls this once per token before updating parenDepth.
     *
     * @param array{
     *     s: string,
     *     len: int,
     *     sepFrom: int,
     *     sepAt: int,
     *     runFrom: int,
     *     runEnd: int,
     *     atBelow: array<int, int>,
     *     parenTo: array<int, int>,
     *     steps: int
     * } $sc
     */
    private static function scanAuthorityLastAt(array &$sc, int $from, string $openWrapper): int
    {
        if ($from < $sc['runFrom'] || $from >= $sc['runEnd']) {
            $s = $sc['s'];
            $len = $sc['len'];
            $runFrom = $from;
            $k = $from;
            while ($k < $len) {
                if ($s[$k] === ':' && $k + 2 < $len && $s[$k + 1] === '/' && $s[$k + 2] === '/') {
                    $k += 3;
                    $sc['steps']++;
                    continue;
                }
                $c = $s[$k];
                if (self::isHardUrlDelimiter($c) || $c === '/' || $c === '?' || $c === '#') {
                    break;
                }
                $sc['steps']++;
                $k++;
            }
            $runEnd = $k;
            $runLen = $runEnd - $runFrom;
            $atBelow = array_fill(0, $runLen + 1, -1);
            $parenTo = array_fill(0, $runLen + 1, $runEnd);
            $lastAt = -1;
            $i = $runFrom;
            while ($i < $runEnd) {
                $sc['steps']++;
                if ($s[$i] === ':' && $i + 2 < $len && $s[$i + 1] === '/' && $s[$i + 2] === '/') {
                    $idx = $i - $runFrom;
                    $atBelow[$idx + 1] = $lastAt;
                    $atBelow[$idx + 2] = $lastAt;
                    $atBelow[$idx + 3] = $lastAt;
                    $i += 3;
                    continue;
                }
                if ($s[$i] === '@') {
                    $lastAt = $i;
                }
                $atBelow[$i - $runFrom + 1] = $lastAt;
                $i++;
            }
            for ($idx = $runLen - 1; $idx >= 0; $idx--) {
                $sc['steps']++;
                $c = $s[$runFrom + $idx];
                if ($c === ')') {
                    $parenTo[$idx] = $runFrom + $idx;
                } elseif ($c === '(') {
                    $m = $parenTo[$idx + 1];
                    $parenTo[$idx] = $m >= $runEnd ? $runEnd : $parenTo[$m + 1 - $runFrom];
                } else {
                    $parenTo[$idx] = $parenTo[$idx + 1];
                }
            }
            $sc['runFrom'] = $runFrom;
            $sc['runEnd'] = $runEnd;
            $sc['atBelow'] = $atBelow;
            $sc['parenTo'] = $parenTo;
        } else {
            $sc['steps']++;
        }

        $stop = $sc['runEnd'];
        if ($openWrapper === '(') {
            $stop = $sc['parenTo'][$from - $sc['runFrom']];
        } elseif ($openWrapper === '\'') {
            for ($k = $from; $k < $sc['runEnd']; $k++) {
                $sc['steps']++;
                if ($sc['s'][$k] === '\'') {
                    $stop = $k;
                    break;
                }
            }
        }
        $lastAt = $sc['atBelow'][$stop - $sc['runFrom']];
        return $lastAt < $from ? -1 : $lastAt;
    }

    /**
     * @param array{
     *     s: string,
     *     len: int,
     *     sepFrom: int,
     *     sepAt: int,
     *     runFrom: int,
     *     runEnd: int,
     *     atBelow: array<int, int>,
     *     parenTo: array<int, int>,
     *     steps: int
     * } $sc
     * @return array{0: int, 1: int, 2: bool}|null
     */
    private static function findNextUrlSep(array &$sc, int $from, int $floor): ?array
    {
        $s = $sc['s'];
        $len = $sc['len'];
        if ($from >= $len) {
            return null;
        }
        $schemeSep = self::scanSchemeSep($sc, $from);
        $limit = $schemeSep >= 0 ? $schemeSep : $len;
        $search = $from;
        while ($search < $limit) {
            $sc['steps']++;
            $j = strpos($s, '//', $search);
            if ($j === false || $j >= $limit) {
                $sc['steps'] += $limit - $search;
                break;
            }
            $sc['steps'] += $j - $search + 2;
            $validBoundary = $j === 0
                || ($s[$j - 1] !== ':'
                    && $s[$j - 1] !== '/'
                    && ($j === $floor || self::isUrlDelimiter($s[$j - 1]) || self::isAdjacentUrlBoundary($s[$j - 1])));
            if ($validBoundary) {
                $k = $j + 2;
                while ($k < $len && $s[$k] === '/') {
                    $sc['steps']++;
                    $k++;
                }
                if ($k < $len && !self::isHardUrlDelimiter($s[$k])) {
                    return [$j, 2, true];
                }
            }
            $search = $j + 2;
        }
        if ($schemeSep >= 0) {
            return [$schemeSep, 3, false];
        }
        return null;
    }

    private static function redactMessageUrls(string $message, #[\SensitiveParameter] string $rawUrl): string
    {
        [$out] = self::redactMessageUrlsCounted($message, $rawUrl);
        return $out;
    }

    /**
     * @return array{0: string, 1: int}
     */
    private static function redactMessageUrlsCounted(string $message, #[\SensitiveParameter] string $rawUrl): array
    {
        if ($message === '') {
            return [$message, 0];
        }
        $message = self::capRedactionInput($message);
        if ($rawUrl !== '') {
            $cleanRaw = self::redactUrl($rawUrl);
            if ($cleanRaw !== $rawUrl || self::hasUrlDelimiter($rawUrl)) {
                $message = self::replaceRawUrl($message, $rawUrl, $cleanRaw);
            }
        }
        $len = strlen($message);
        $sc = [
            's' => $message,
            'len' => $len,
            'sepFrom' => -1,
            'sepAt' => -1,
            'runFrom' => -1,
            'runEnd' => -1,
            'atBelow' => [],
            'parenTo' => [],
            'steps' => 0,
        ];
        $match = self::findNextUrlSep($sc, 0, 0);
        if ($match === null) {
            return [$message, $sc['steps']];
        }
        $emitted = 0;
        $floor = 0;
        $out = '';
        while ($match !== null) {
            $sc['steps']++;
            [$sep, $sepLen, $isProtoRel] = $match;
            $rawSchemeStart = $sep;
            $schemeStart = $sep;
            if (!$isProtoRel) {
                while ($rawSchemeStart > $floor && self::isSchemeChar($message[$rawSchemeStart - 1])) {
                    $sc['steps']++;
                    $rawSchemeStart--;
                }
                $schemeStart = $rawSchemeStart;
                while ($schemeStart < $sep && !self::isAsciiAlphaByte(ord($message[$schemeStart]))) {
                    $sc['steps']++;
                    $schemeStart++;
                }
            }
            $openWrapper = ($rawSchemeStart > 0 && ($message[$rawSchemeStart - 1] === '(' || $message[$rawSchemeStart - 1] === '\''))
                ? $message[$rawSchemeStart - 1]
                : '';
            $authStart = $sep + $sepLen;
            while ($authStart < $len && $message[$authStart] === '/') {
                $sc['steps']++;
                $authStart++;
            }
            $curNext = self::findNextUrlSep($sc, $authStart, $authStart);
            $urlEnd = $authStart;
            $hasQueryOrFragment = false;
            $hasSlash = false;
            $hasAt = false;
            $inBrackets = false;
            $colonIdx = -1;
            $firstNonDigitAfterColon = -1;
            $parenDepth = 0;
            $authorityLastAt = -2;
            while ($urlEnd < $len) {
                $sc['steps']++;
                $ch = $message[$urlEnd];
                if (self::isUrlDelimiter($ch)) {
                    if (self::isHardUrlDelimiter($ch)) {
                        break;
                    }
                    if ($ch === '\'' && $openWrapper === '\'') {
                        break;
                    }
                    if ($ch === ')' && $openWrapper === '(' && $parenDepth === 0) {
                        break;
                    }
                    if (!$hasSlash && !$hasQueryOrFragment) {
                        if ($authorityLastAt === -2) {
                            $authorityLastAt = self::scanAuthorityLastAt($sc, $urlEnd, $openWrapper);
                        }
                        if ($urlEnd >= $authorityLastAt) {
                            break;
                        }
                    }
                    if ($ch === '(') {
                        $parenDepth++;
                    } elseif ($ch === ')' && $parenDepth > 0) {
                        $parenDepth--;
                    }
                    $urlEnd++;
                    continue;
                }
                if ($hasQueryOrFragment && self::isQueryTailStop($message, $urlEnd, $len)) {
                    break;
                }
                if ($ch === '?' || $ch === '#') {
                    $hasQueryOrFragment = true;
                }
                if (!$hasQueryOrFragment && $curNext !== null && $urlEnd === $curNext[0]) {
                    [$curNextSep, $curNextSepLen, $curNextIsProtoRel] = $curNext;
                    $nextSchemeStart = $curNextSep;
                    if (!$curNextIsProtoRel) {
                        while ($nextSchemeStart > $authStart && self::isSchemeChar($message[$nextSchemeStart - 1])) {
                            $sc['steps']++;
                            $nextSchemeStart--;
                        }
                        while ($nextSchemeStart < $curNextSep && !self::isAsciiAlphaByte(ord($message[$nextSchemeStart]))) {
                            $sc['steps']++;
                            $nextSchemeStart++;
                        }
                    }
                    $canSplit = false;
                    $splitEnd = $nextSchemeStart;
                    if ($curNextIsProtoRel || $nextSchemeStart < $curNextSep) {
                        if ($nextSchemeStart === $authStart) {
                            $canSplit = true;
                        } else {
                            $boundaryIdx = $nextSchemeStart - 1;
                            $boundaryCh = $message[$boundaryIdx];
                            if (self::isAdjacentUrlBoundary($boundaryCh)) {
                                if ($hasSlash || $boundaryCh === '/' || $hasAt || $colonIdx === -1) {
                                    $canSplit = true;
                                } elseif (
                                    $boundaryIdx > $colonIdx + 1
                                    && ($firstNonDigitAfterColon === -1 || $firstNonDigitAfterColon >= $boundaryIdx)
                                ) {
                                    $canSplit = true;
                                }
                                if ($canSplit && $boundaryCh !== '/' && $boundaryIdx > $authStart) {
                                    $splitEnd = $boundaryIdx;
                                }
                            }
                        }
                    }
                    if ($canSplit) {
                        $urlEnd = $splitEnd;
                        break;
                    }
                    if (!$hasSlash && !$hasAt && $colonIdx !== -1 && $firstNonDigitAfterColon === -1) {
                        $firstNonDigitAfterColon = $urlEnd;
                    }
                    $urlEnd += $curNextSepLen;
                    $curNext = self::findNextUrlSep($sc, $curNextSep + $curNextSepLen, $authStart);
                    continue;
                }
                if (!$hasSlash) {
                    if ($ch === '/') {
                        $hasSlash = true;
                    } elseif ($ch === '@') {
                        $hasAt = true;
                    } elseif ($ch === '[' && !$hasAt && $colonIdx === -1) {
                        $inBrackets = true;
                    } elseif ($ch === ']' && $inBrackets) {
                        $inBrackets = false;
                    } elseif ($ch === ':' && !$hasAt && !$inBrackets && $colonIdx === -1) {
                        $colonIdx = $urlEnd;
                    } elseif (
                        $colonIdx !== -1
                        && !$hasAt
                        && $firstNonDigitAfterColon === -1
                        && ($ch < '0' || $ch > '9')
                    ) {
                        $firstNonDigitAfterColon = $urlEnd;
                    }
                }
                $urlEnd++;
            }
            if ($urlEnd > $authStart) {
                $rawSeg = substr($message, $schemeStart, $urlEnd - $schemeStart);
                $cleanSeg = self::redactUrl($rawSeg);
                if ($cleanSeg !== $rawSeg) {
                    $out .= substr($message, $emitted, $schemeStart - $emitted) . $cleanSeg;
                    $emitted = $urlEnd;
                }
                $floor = $urlEnd;
                $match = ($curNext !== null && $curNext[0] >= $urlEnd)
                    ? $curNext
                    : self::findNextUrlSep($sc, $urlEnd, $floor);
                continue;
            }
            $match = $curNext;
        }
        return [$emitted === 0 ? $message : $out . substr($message, $emitted), $sc['steps']];
    }

    private static function isPublicMethod(object $obj, string $method): bool
    {
        return method_exists($obj, $method) && is_callable([$obj, $method]);
    }

    /**
     * Extract all properties (public, protected, private, including parent private properties)
     * of an object with NUL-mangled visibility prefixes stripped so they can be inspected and
     * rebuilt safely onto a stdClass.
     *
     * @return array<int|string, mixed>
     */
    private static function extractObjectProperties(object $obj): array
    {
        $raw = (array) $obj;
        $out = [];
        foreach ($raw as $rawKey => $val) {
            if (is_string($rawKey) && str_contains($rawKey, "\0")) {
                $pos = strrpos($rawKey, "\0");
                $name = $pos !== false ? substr($rawKey, $pos + 1) : $rawKey;
                if ($name === '' || array_key_exists($name, $out)) {
                    $prefix = trim(str_replace("\0", '::', substr($rawKey, 0, $pos !== false ? $pos : 0)), ':');
                    $name = ($prefix !== '' ? $prefix . '::' : '') . $name;
                    while ($name === '' || array_key_exists($name, $out)) {
                        $name .= '_';
                    }
                }
                $out[$name] = $val;
            } else {
                $out[$rawKey] = $val;
            }
        }
        return $out;
    }

    private static function makeFallbackRequest(string $rawUrl): Request
    {
        try {
            return new Request('GET', self::redactUrl($rawUrl));
        } catch (\Throwable) {
            return new Request('GET', '');
        }
    }

    /**
     * @param list<string> $names
     * @return array{0: \Psr\Http\Message\RequestInterface, 1: bool}
     */
    private static function withoutCredentialHeaders(
        #[\SensitiveParameter] \Psr\Http\Message\RequestInterface $request,
        array $names
    ): array {
        $removed = false;
        foreach (array_merge(['X-API-Key'], $names) as $name) {
            if ($request->hasHeader($name)) {
                $request = $request->withoutHeader($name);
                $removed = true;
            }
        }
        return [$request, $removed];
    }

    private static function replaceRequest(
        #[\SensitiveParameter] \Throwable $e,
        #[\SensitiveParameter] \Psr\Http\Message\RequestInterface $clean
    ): bool {
        $updated = [];
        for ($rc = new \ReflectionClass($e); $rc !== false; $rc = $rc->getParentClass()) {
            if (!$rc->hasProperty('request')) {
                continue;
            }
            $prop = $rc->getProperty('request');
            if ($prop->getDeclaringClass()->getName() !== $rc->getName()) {
                continue;
            }
            if ($prop->isStatic() || $prop->isReadOnly()) {
                foreach ($updated as [$p, $wasInit, $oldVal]) {
                    if ($wasInit) {
                        $p->setValue($e, $oldVal);
                    }
                }
                return false;
            }
            try {
                $wasInit = $prop->isInitialized($e);
                $oldVal = $wasInit ? $prop->getValue($e) : null;
                $prop->setValue($e, $clean);
                $updated[] = [$prop, $wasInit, $oldVal];
            } catch (\Throwable) {
                foreach ($updated as [$p, $wasInit, $oldVal]) {
                    if ($wasInit) {
                        $p->setValue($e, $oldVal);
                    }
                }
                return false;
            }
        }
        if ($updated === [] || !self::isPublicMethod($e, 'getRequest')) {
            return false;
        }
        try {
            if ($e->getRequest() === $clean) {
                return true;
            }
        } catch (\Throwable) {
        }
        foreach ($updated as [$p, $wasInit, $oldVal]) {
            if ($wasInit) {
                $p->setValue($e, $oldVal);
            }
        }
        return false;
    }

    /**
     * @param list<string> $names
     * @return array{0: \Psr\Http\Message\RequestInterface, 1: bool, 2: bool}
     */
    private static function sanitizeRequestParts(
        #[\SensitiveParameter] \Psr\Http\Message\RequestInterface $request,
        #[\SensitiveParameter] string $rawUrl,
        array $names = []
    ): array {
        $headersRemoved = false;
        try {
            [$request, $headersRemoved] = self::withoutCredentialHeaders($request, $names);
            $uri = $request->getUri();
            $uriPartsDirty = $uri->getUserInfo() !== '' || $uri->getQuery() !== '' || $uri->getFragment() !== '';
            $baseUri = $uriPartsDirty ? $uri->withUserInfo('')->withQuery('')->withFragment('') : $uri;
            $baseStr = (string) $baseUri;
        } catch (\Throwable) {
            try {
                $clean = $request->withUri(new \GuzzleHttp\Psr7\Uri(''));
                [$clean] = self::withoutCredentialHeaders($clean, $names);
                return [$clean, true, true];
            } catch (\Throwable) {
                return [new Request('GET', ''), true, true];
            }
        }
        $redactedStr = self::redactMessageUrls(self::redactUrl($baseStr), $rawUrl);
        if ($redactedStr !== $baseStr) {
            try {
                $newUri = new \GuzzleHttp\Psr7\Uri($redactedStr);
            } catch (\Throwable) {
                $newUri = new \GuzzleHttp\Psr7\Uri('');
            }
            return [$request->withUri($newUri), true, $headersRemoved];
        }
        if ($uriPartsDirty) {
            return [$request->withUri($baseUri), true, $headersRemoved];
        }
        return [$request, false, $headersRemoved];
    }

    /**
     * @param list<string> $names
     * @return array{0: \Psr\Http\Message\RequestInterface, 1: bool}
     */
    private static function sanitizeRequest(
        #[\SensitiveParameter] \Psr\Http\Message\RequestInterface $request,
        #[\SensitiveParameter] string $rawUrl,
        array $names = []
    ): array {
        [$cleanRequest, $uriDirty, $headersRemoved] = self::sanitizeRequestParts($request, $rawUrl, $names);
        return [$cleanRequest, $uriDirty || $headersRemoved];
    }

    /**
     * @param array<mixed> $ctx
     * @param array<string, bool> $inProgressRefs
     * @param array<int, bool> $inProgressObjects
     * @param list<string> $names
     * @return array{0: array<mixed>, 1: bool}
     */
    private static function sanitizeHandlerContext(
        array $ctx,
        #[\SensitiveParameter] string $rawUrl,
        int $depth = 0,
        array $inProgressRefs = [],
        array $inProgressObjects = [],
        array $names = []
    ): array {
        $changed = false;
        $clean = [];
        foreach ($ctx as $key => $value) {
            if (is_string($value)) {
                $redacted = ($key === 'url' || $key === 'redirect_url' || str_starts_with($value, '://') || str_starts_with($value, '//'))
                    ? self::redactMessageUrls(self::redactUrl($value), $rawUrl)
                    : self::redactMessageUrls($value, $rawUrl);
                if ($redacted !== $value) {
                    $changed = true;
                }
                $clean[$key] = $redacted;
            } elseif (is_array($value)) {
                $refId = \ReflectionReference::fromArrayElement($ctx, $key)?->getId();
                if ($depth >= self::MAX_HANDLER_CONTEXT_DEPTH || ($refId !== null && isset($inProgressRefs[$refId]))) {
                    $changed = true;
                    $clean[$key] = '[redacted]';
                } else {
                    $nextRefs = $inProgressRefs;
                    if ($refId !== null) {
                        $nextRefs[$refId] = true;
                    }
                    [$subClean, $subChanged] = self::sanitizeHandlerContext(
                        $value,
                        $rawUrl,
                        $depth + 1,
                        $nextRefs,
                        $inProgressObjects,
                        $names
                    );
                    if ($subChanged) {
                        $changed = true;
                    }
                    $clean[$key] = $subClean;
                }
            } elseif ($value instanceof \Psr\Http\Message\UriInterface) {
                try {
                    $uriDirty = $value->getUserInfo() !== '' || $value->getQuery() !== '' || $value->getFragment() !== '';
                    $cleanUri = $uriDirty ? $value->withUserInfo('')->withQuery('')->withFragment('') : $value;
                    $uriStr = (string) $cleanUri;
                } catch (\Throwable) {
                    $changed = true;
                    $clean[$key] = '[redacted]';
                    continue;
                }
                $redactedStr = self::redactMessageUrls(self::redactUrl($uriStr), $rawUrl);
                if ($redactedStr !== $uriStr) {
                    $changed = true;
                    $clean[$key] = $redactedStr;
                } elseif ($uriDirty) {
                    $changed = true;
                    $clean[$key] = $cleanUri;
                } else {
                    $clean[$key] = $value;
                }
            } elseif ($value instanceof \Psr\Http\Message\RequestInterface) {
                [$cleanReq, $reqDirty] = self::sanitizeRequest($value, $rawUrl, $names);
                if ($reqDirty) {
                    $changed = true;
                }
                $clean[$key] = $cleanReq;
            } elseif ($value instanceof \Closure) {
                $objId = spl_object_id($value);
                if ($depth >= self::MAX_HANDLER_CONTEXT_DEPTH || isset($inProgressObjects[$objId])) {
                    $changed = true;
                    $clean[$key] = '[redacted]';
                } else {
                    try {
                        $captured = (new \ReflectionFunction($value))->getStaticVariables();
                    } catch (\Throwable) {
                        $changed = true;
                        $clean[$key] = '[redacted]';
                        continue;
                    }
                    if ($captured === []) {
                        $clean[$key] = $value;
                    } else {
                        $nextObjects = $inProgressObjects;
                        $nextObjects[$objId] = true;
                        [, $capChanged] = self::sanitizeHandlerContext(
                            $captured,
                            $rawUrl,
                            $depth + 1,
                            $inProgressRefs,
                            $nextObjects,
                            $names
                        );
                        if ($capChanged) {
                            $changed = true;
                            $clean[$key] = '[redacted]';
                        } else {
                            $clean[$key] = $value;
                        }
                    }
                }
            } elseif ($value instanceof \Stringable) {
                try {
                    $str = (string) $value;
                } catch (\Throwable) {
                    $changed = true;
                    $clean[$key] = '[redacted]';
                    continue;
                }
                $redacted = ($key === 'url' || $key === 'redirect_url' || self::startsWithUrlScheme($str))
                    ? self::redactMessageUrls(self::redactUrl($str), $rawUrl)
                    : self::redactMessageUrls($str, $rawUrl);
                if ($redacted !== $str) {
                    $changed = true;
                    $clean[$key] = $redacted;
                } else {
                    $objId = spl_object_id($value);
                    if ($depth >= self::MAX_HANDLER_CONTEXT_DEPTH || isset($inProgressObjects[$objId])) {
                        $changed = true;
                        $clean[$key] = '[redacted]';
                    } else {
                        $vars = self::extractObjectProperties($value);
                        if ($vars === []) {
                            $clean[$key] = $value;
                        } else {
                            $nextObjects = $inProgressObjects;
                            $nextObjects[$objId] = true;
                            [$cleanVars, $varsChanged] = self::sanitizeHandlerContext(
                                $vars,
                                $rawUrl,
                                $depth + 1,
                                $inProgressRefs,
                                $nextObjects,
                                $names
                            );
                            if ($varsChanged) {
                                $changed = true;
                                $cleanObj = new \stdClass();
                                foreach ($cleanVars as $prop => $propVal) {
                                    $cleanObj->{(string) $prop} = $propVal;
                                }
                                $clean[$key] = $cleanObj;
                            } else {
                                $clean[$key] = $value;
                            }
                        }
                    }
                }
            } elseif (is_object($value)) {
                $objId = spl_object_id($value);
                if ($depth >= self::MAX_HANDLER_CONTEXT_DEPTH || isset($inProgressObjects[$objId])) {
                    $changed = true;
                    $clean[$key] = '[redacted]';
                } else {
                    $vars = self::extractObjectProperties($value);
                    if ($vars === []) {
                        $clean[$key] = $value;
                    } else {
                        $nextObjects = $inProgressObjects;
                        $nextObjects[$objId] = true;
                        [$cleanVars, $varsChanged] = self::sanitizeHandlerContext(
                            $vars,
                            $rawUrl,
                            $depth + 1,
                            $inProgressRefs,
                            $nextObjects,
                            $names
                        );
                        if ($varsChanged) {
                            $changed = true;
                            $cleanObj = new \stdClass();
                            foreach ($cleanVars as $prop => $propVal) {
                                $cleanObj->{(string) $prop} = $propVal;
                            }
                            $clean[$key] = $cleanObj;
                        } else {
                            $clean[$key] = $value;
                        }
                    }
                }
            } else {
                $clean[$key] = $value;
            }
        }
        return [$changed ? $clean : $ctx, $changed];
    }

    /** @param list<string> $names */
    private static function hasDirtyPreviousChain(
        #[\SensitiveParameter] \Throwable $e,
        #[\SensitiveParameter] string $rawUrl,
        array $names = []
    ): bool {
        $visited = [spl_object_id($e) => true];
        $curr = $e->getPrevious();
        while ($curr !== null) {
            $id = spl_object_id($curr);
            if (isset($visited[$id])) {
                break;
            }
            $visited[$id] = true;
            $msg = $curr->getMessage();
            if (self::redactMessageUrls($msg, $rawUrl) !== $msg) {
                return true;
            }
            if (self::isPublicMethod($curr, 'getRequest')) {
                try {
                    $req = $curr->getRequest();
                } catch (\Throwable) {
                    return true;
                }
                if ($req instanceof \Psr\Http\Message\RequestInterface) {
                    [, $reqDirty] = self::sanitizeRequest($req, $rawUrl, $names);
                    if ($reqDirty) {
                        return true;
                    }
                }
            }
            if (self::isPublicMethod($curr, 'getHandlerContext')) {
                try {
                    $ctx = $curr->getHandlerContext();
                } catch (\Throwable) {
                    return true;
                }
                if (is_array($ctx)) {
                    [, $ctxDirty] = self::sanitizeHandlerContext($ctx, $rawUrl, 0, [], [], $names);
                    if ($ctxDirty) {
                        return true;
                    }
                }
            }
            $curr = $curr->getPrevious();
        }
        return false;
    }

    private static function paramAcceptsValue(\ReflectionParameter $param, mixed $value): bool
    {
        if ($value === null) {
            return $param->allowsNull();
        }
        $type = $param->getType();
        if ($type === null) {
            return true;
        }
        $types = $type instanceof \ReflectionUnionType ? $type->getTypes() : [$type];
        foreach ($types as $member) {
            if (!$member instanceof \ReflectionNamedType) {
                continue;
            }
            $name = $member->getName();
            if ($name === 'mixed') {
                return true;
            }
            if (is_string($value) && $name === 'string') {
                return true;
            }
            if (is_int($value) && ($name === 'int' || $name === 'float')) {
                return true;
            }
            if (is_array($value) && ($name === 'array' || $name === 'iterable')) {
                return true;
            }
            if (is_object($value) && ($name === 'object' || $value instanceof $name)) {
                return true;
            }
        }
        return false;
    }

    private function sanitizeConnectException(
        #[\SensitiveParameter] ConnectException $e,
        #[\SensitiveParameter] string $rawUrl
    ): ConnectException {
        try {
            $request = $e->getRequest();
            [$cleanRequest, $uriNeedsRedaction, $headersRemoved] = self::sanitizeRequestParts($request, $rawUrl, $this->headerNames);
        } catch (\Throwable) {
            $cleanRequest = self::makeFallbackRequest($rawUrl);
            $uriNeedsRedaction = true;
            $headersRemoved = false;
        }
        $cleanMessage = self::redactMessageUrls($e->getMessage(), $rawUrl);
        $ctxFailed = false;
        $ctx = [];
        if (self::isPublicMethod($e, 'getHandlerContext')) {
            try {
                $rawCtx = $e->getHandlerContext();
                $ctx = is_array($rawCtx) ? $rawCtx : [];
            } catch (\Throwable) {
                $ctxFailed = true;
            }
        }
        [$cleanCtx, $ctxChanged] = self::sanitizeHandlerContext($ctx, $rawUrl, 0, [], [], $this->headerNames);
        if ($ctxFailed) {
            $ctxChanged = true;
        }
        $prevDirty = self::hasDirtyPreviousChain($e, $rawUrl, $this->headerNames);
        if (!$uriNeedsRedaction && $cleanMessage === $e->getMessage() && !$ctxChanged && !$prevDirty) {
            if (!$headersRemoved || self::replaceRequest($e, $cleanRequest)) {
                return $e;
            }
        }
        $cleanPrevious = $prevDirty ? null : $e->getPrevious();
        return new ConnectException($cleanMessage, $cleanRequest, $cleanPrevious, $cleanCtx);
    }

    private function sanitizeRequestException(
        #[\SensitiveParameter] RequestException $e,
        #[\SensitiveParameter] string $rawUrl
    ): RequestException {
        try {
            $request = $e->getRequest();
            [$cleanRequest, $uriNeedsRedaction, $headersRemoved] = self::sanitizeRequestParts($request, $rawUrl, $this->headerNames);
        } catch (\Throwable) {
            $cleanRequest = self::makeFallbackRequest($rawUrl);
            $uriNeedsRedaction = true;
            $headersRemoved = false;
        }
        $cleanMessage = self::redactMessageUrls($e->getMessage(), $rawUrl);
        $ctxFailed = false;
        $ctx = [];
        if (self::isPublicMethod($e, 'getHandlerContext')) {
            try {
                $rawCtx = $e->getHandlerContext();
                $ctx = is_array($rawCtx) ? $rawCtx : [];
            } catch (\Throwable) {
                $ctxFailed = true;
            }
        }
        [$cleanCtx, $ctxChanged] = self::sanitizeHandlerContext($ctx, $rawUrl, 0, [], [], $this->headerNames);
        if ($ctxFailed) {
            $ctxChanged = true;
        }
        $response = null;
        $responseFailed = false;
        if (self::isPublicMethod($e, 'getResponse')) {
            try {
                $rawResponse = $e->getResponse();
                if ($rawResponse instanceof ResponseInterface) {
                    $response = $rawResponse;
                } elseif ($rawResponse !== null) {
                    $responseFailed = true;
                }
            } catch (\Throwable) {
                $responseFailed = true;
            }
        }
        $prevDirty = self::hasDirtyPreviousChain($e, $rawUrl, $this->headerNames);
        if (!$uriNeedsRedaction && $cleanMessage === $e->getMessage() && !$ctxChanged && !$responseFailed && !$prevDirty) {
            if (!$headersRemoved || self::replaceRequest($e, $cleanRequest)) {
                return $e;
            }
        }
        $cleanPrevious = $prevDirty ? null : $e->getPrevious();
        $hasGuzzle7Signature = method_exists(RequestException::class, 'getResponse');
        $cls = get_class($e);
        if ($cls !== RequestException::class && $response !== null) {
            $ctor = (new \ReflectionClass($cls))->getConstructor();
            if ($ctor !== null && $ctor->isPublic()) {
                $params = $ctor->getParameters();
                $required = $ctor->getNumberOfRequiredParameters();
                if ($hasGuzzle7Signature
                    && is_a($cls, \GuzzleHttp\Exception\BadResponseException::class, true)
                    && count($params) >= 3
                    && $required <= 5
                    && self::paramAcceptsValue($params[0], $cleanMessage)
                    && self::paramAcceptsValue($params[1], $cleanRequest)
                    && self::paramAcceptsValue($params[2], $response)
                ) {
                    $args = [$cleanMessage, $cleanRequest, $response];
                    $canBuild = true;
                    if (isset($params[3])) {
                        if (self::paramAcceptsValue($params[3], $cleanPrevious)) {
                            $args[] = $cleanPrevious;
                            if (isset($params[4])) {
                                if (self::paramAcceptsValue($params[4], $cleanCtx)) {
                                    $args[] = $cleanCtx;
                                } elseif (!$params[4]->isOptional() || $ctxChanged) {
                                    $canBuild = false;
                                }
                            } elseif ($ctxChanged) {
                                $canBuild = false;
                            }
                        } elseif (!$params[3]->isOptional() || $ctxChanged) {
                            $canBuild = false;
                        }
                    } elseif ($ctxChanged) {
                        $canBuild = false;
                    }
                    if ($canBuild && count($args) >= $required) {
                        try {
                            return new $cls(...$args);
                        } catch (\Throwable) {
                            // Fall through to base RequestException below.
                        }
                    }
                }
                if (!$hasGuzzle7Signature
                    && is_a($cls, ResponseException::class, true)
                    && count($params) >= 3
                    && $required <= 4
                    && self::paramAcceptsValue($params[0], $cleanMessage)
                    && self::paramAcceptsValue($params[1], $cleanRequest)
                    && self::paramAcceptsValue($params[2], $response)
                ) {
                    $args = [$cleanMessage, $cleanRequest, $response];
                    $canBuild = true;
                    if (isset($params[3])) {
                        if (self::paramAcceptsValue($params[3], $cleanPrevious)) {
                            $args[] = $cleanPrevious;
                        } elseif (!$params[3]->isOptional()) {
                            $canBuild = false;
                        }
                    }
                    if ($canBuild && count($args) >= $required) {
                        try {
                            return new $cls(...$args);
                        } catch (\Throwable) {
                            // Fall through to base RequestException below.
                        }
                    }
                }
            }
        }
        // Guzzle 7 takes (?ResponseInterface, ?Throwable, array); Guzzle 8 takes (int $code, ?Throwable).
        if ($hasGuzzle7Signature) {
            return new RequestException($cleanMessage, $cleanRequest, $response, $cleanPrevious, $cleanCtx);
        }
        return new RequestException($cleanMessage, $cleanRequest, (int) $e->getCode(), $cleanPrevious);
    }

    private function sanitizeTransferException(
        #[\SensitiveParameter] TransferException $e,
        #[\SensitiveParameter] string $rawUrl
    ): TransferException {
        $request = null;
        $reqFailed = false;
        if (self::isPublicMethod($e, 'getRequest')) {
            try {
                $request = $e->getRequest();
            } catch (\Throwable) {
                $reqFailed = true;
            }
        }
        $cleanRequest = null;
        $uriNeedsRedaction = $reqFailed;
        $headersRemoved = false;
        if ($request instanceof \Psr\Http\Message\RequestInterface) {
            [$cleanRequest, $uriNeedsRedaction, $headersRemoved] = self::sanitizeRequestParts($request, $rawUrl, $this->headerNames);
        } elseif ($reqFailed && method_exists(TransferException::class, 'getRequest')) {
            $cleanRequest = self::makeFallbackRequest($rawUrl);
        }
        $cleanMessage = self::redactMessageUrls($e->getMessage(), $rawUrl);
        $ctxFailed = false;
        $ctx = [];
        if (self::isPublicMethod($e, 'getHandlerContext')) {
            try {
                $rawCtx = $e->getHandlerContext();
                $ctx = is_array($rawCtx) ? $rawCtx : [];
            } catch (\Throwable) {
                $ctxFailed = true;
            }
        }
        [$cleanCtx, $ctxChanged] = self::sanitizeHandlerContext($ctx, $rawUrl, 0, [], [], $this->headerNames);
        if ($ctxFailed) {
            $ctxChanged = true;
        }
        $prevDirty = self::hasDirtyPreviousChain($e, $rawUrl, $this->headerNames);
        if (!$uriNeedsRedaction && $cleanMessage === $e->getMessage() && !$ctxChanged && !$prevDirty) {
            if (!$headersRemoved || ($cleanRequest !== null && self::replaceRequest($e, $cleanRequest))) {
                return $e;
            }
        }
        $cleanPrevious = $prevDirty ? null : $e->getPrevious();
        $cls = get_class($e);
        $ctor = (new \ReflectionClass($cls))->getConstructor();
        $params = $ctor !== null ? $ctor->getParameters() : [];
        if ($cleanRequest !== null) {
            if ($ctor !== null
                && $ctor->isPublic()
                && count($params) >= 2
                && $ctor->getNumberOfRequiredParameters() <= 5
                && self::paramAcceptsValue($params[0], $cleanMessage)
                && self::paramAcceptsValue($params[1], $cleanRequest)
                && !self::paramAcceptsValue($params[1], 0)
            ) {
                $args = [$cleanMessage, $cleanRequest];
                $canBuild = true;
                if (isset($params[2])) {
                    if (self::paramAcceptsValue($params[2], (int) $e->getCode()) && !self::paramAcceptsValue($params[2], null)) {
                        $args[] = (int) $e->getCode();
                        if (isset($params[3])) {
                            if (self::paramAcceptsValue($params[3], $cleanPrevious)) {
                                $args[] = $cleanPrevious;
                                if (isset($params[4])) {
                                    if (self::paramAcceptsValue($params[4], $cleanCtx)) {
                                        $args[] = $cleanCtx;
                                    } elseif (!$params[4]->isOptional() || $ctxChanged) {
                                        $canBuild = false;
                                    }
                                } elseif ($ctxChanged) {
                                    $canBuild = false;
                                }
                            } elseif (!$params[3]->isOptional() || $ctxChanged) {
                                $canBuild = false;
                            }
                        } elseif ($ctxChanged) {
                            $canBuild = false;
                        }
                    } elseif (self::paramAcceptsValue($params[2], $cleanPrevious)) {
                        $args[] = $cleanPrevious;
                        if (isset($params[3])) {
                            if (self::paramAcceptsValue($params[3], $cleanCtx)) {
                                $args[] = $cleanCtx;
                            } elseif (!$params[3]->isOptional() || $ctxChanged) {
                                $canBuild = false;
                            }
                        } elseif ($ctxChanged) {
                            $canBuild = false;
                        }
                    } elseif (!$params[2]->isOptional() || $ctxChanged) {
                        $canBuild = false;
                    }
                } elseif ($ctxChanged) {
                    $canBuild = false;
                }
                if ($canBuild && count($args) >= $ctor->getNumberOfRequiredParameters()) {
                    try {
                        return new $cls(...$args);
                    } catch (\Throwable) {
                        // Fall through to standard exception below.
                    }
                }
            }
            if (class_exists(\GuzzleHttp\Exception\NetworkException::class)
                && $e instanceof \GuzzleHttp\Exception\NetworkException) {
                return new \GuzzleHttp\Exception\NetworkException($cleanMessage, $cleanRequest, $cleanPrevious);
            }
            if (method_exists(TransferException::class, 'getRequest')) {
                return new TransferException($cleanMessage, $cleanRequest, (int) $e->getCode(), $cleanPrevious);
            }
        }
        if ($cls === TransferException::class) {
            return new TransferException($cleanMessage, (int) $e->getCode(), $cleanPrevious);
        }
        if ($ctor === null && !$ctxChanged) {
            try {
                return new $cls($cleanMessage, (int) $e->getCode(), $cleanPrevious);
            } catch (\Throwable) {
                // Fall through to base TransferException below.
            }
        } elseif ($ctor !== null
            && $ctor->isPublic()
            && count($params) >= 1
            && $ctor->getNumberOfRequiredParameters() <= 4
            && self::paramAcceptsValue($params[0], $cleanMessage)
        ) {
            $args = [$cleanMessage];
            $canBuild = true;
            if (isset($params[1])) {
                if (self::paramAcceptsValue($params[1], (int) $e->getCode())) {
                    $args[] = (int) $e->getCode();
                    if (isset($params[2])) {
                        if (self::paramAcceptsValue($params[2], $cleanPrevious)) {
                            $args[] = $cleanPrevious;
                            if (isset($params[3])) {
                                if (self::paramAcceptsValue($params[3], $cleanCtx)) {
                                    $args[] = $cleanCtx;
                                } elseif (!$params[3]->isOptional() || $ctxChanged) {
                                    $canBuild = false;
                                }
                            } elseif ($ctxChanged) {
                                $canBuild = false;
                            }
                        } elseif (!$params[2]->isOptional() || $ctxChanged) {
                            $canBuild = false;
                        }
                    } elseif ($ctxChanged) {
                        $canBuild = false;
                    }
                } elseif (!$params[1]->isOptional() || $ctxChanged) {
                    $canBuild = false;
                }
            } elseif ($ctxChanged) {
                $canBuild = false;
            }
            if ($canBuild && count($args) >= $ctor->getNumberOfRequiredParameters()) {
                try {
                    return new $cls(...$args);
                } catch (\Throwable) {
                    // Fall through to base TransferException below.
                }
            }
        }
        return new TransferException($cleanMessage, (int) $e->getCode(), $cleanPrevious);
    }

    /**
     * Guzzle's stream handler (a host without ext-curl) reports a gateway that stays silent past the timeout
     * as a plain ConnectException (before the headers, Guzzle 7) or a RequestException without a response
     * (before the headers on Guzzle 8, in the middle of the body on Guzzle 7): no errno, no timeout text.
     * Such a failure is a timeout when it took at least the whole timeout. cURL failures carry their own
     * "cURL error" text and are left alone, and a timeout of 0 (no bound) never matches.
     *
     * The start is hrtime(true), an int on 64-bit PHP and a float on 32-bit PHP.
     */
    private function failedAfterTimeout(\Throwable $e, int|float $startedNs): bool
    {
        $hasResponse = false;
        if (self::isPublicMethod($e, 'hasResponse')) {
            try {
                $hasResponse = (bool) $e->hasResponse();
            } catch (\Throwable) {
                $hasResponse = false;
            }
        }
        return $this->timeout > 0
            && (hrtime(true) - $startedNs) / 1e9 >= $this->timeout
            && !str_starts_with($e->getMessage(), 'cURL error')
            && !$e instanceof ResponseException
            && !$hasResponse;
    }

    private function buildApiException(ResponseInterface $response, string $method, string $path): OpenWAApiException
    {
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        $data = null;
        if ($text !== '') {
            $decoded = json_decode($text, true);
            $data = ($decoded === null && json_last_error() !== JSON_ERROR_NONE) ? $text : $decoded;
        }

        // NestJS envelope: {statusCode, message, error}. `error` is sometimes absent
        // (e.g. some 500s), so detect on statusCode + message and treat error as optional.
        $envelope = is_array($data) && isset($data['statusCode'], $data['message']) ? $data : null;
        $rawMessage = $envelope['message'] ?? $data;
        if (is_array($rawMessage)) {
            if (!array_is_list($rawMessage)) {
                // A non-envelope JSON object (e.g. readiness 503's {status, details}).
                $messageText = (string) json_encode($rawMessage, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            } else {
                $messageText = implode(', ', array_map(
                    static function (mixed $v): string {
                        if (is_string($v)) {
                            return $v;
                        }
                        if ($v === null) {
                            return 'null';
                        }
                        if (is_bool($v)) {
                            return $v ? 'true' : 'false';
                        }
                        if (is_array($v)) {
                            return (string) json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
                        }
                        return (string) $v;
                    },
                    $rawMessage,
                ));
            }
        } elseif (is_string($rawMessage)) {
            $messageText = $rawMessage;
        } elseif (is_bool($rawMessage)) {
            $messageText = $rawMessage ? 'true' : 'false';
        } else {
            $messageText = $rawMessage === null ? $response->getReasonPhrase() : (string) $rawMessage;
        }
        $reason = $response->getReasonPhrase();
        $message = "OpenWA API {$status} {$reason} — {$method} {$path}: {$messageText}";

        // An intermediary that rewrites the body may send a non-string `error`; the kind stays unset then.
        $errorKind = is_string($envelope['error'] ?? null) ? $envelope['error'] : null;

        return OpenWAApiException::classify(
            $status,
            $message,
            $data,
            $errorKind,
            $response->getHeaders(),
        );
    }
}
