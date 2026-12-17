<?php

declare(strict_types=1);

namespace OpenWA\Tests;

use OpenWA\Exceptions\OpenWAException;
use PHPUnit\Framework\TestCase;

class HttpExecutorTest extends TestCase
{
    /**
     * The path is appended to the base URL, so one without a leading "/" could move the
     * host and carry the API key elsewhere. It is refused before anything is sent.
     */
    public function testPathWithoutLeadingSlashIsRefusedBeforeSending(): void
    {
        $backend = new MockBackend();
        $client = $backend->makeClient();
        foreach (['.evil.example/x', '@evil.example/x', 'api/sessions'] as $path) {
            try {
                $client->request('GET', $path);
                $this->fail("Expected InvalidArgumentException for {$path}");
            } catch (\InvalidArgumentException $e) {
                $this->assertStringContainsString('path must begin with "/"', $e->getMessage());
            }
        }
        $this->assertSame([], $backend->calls());
    }

    public function testPathWithDotSegmentsIsRefusedBeforeSending(): void
    {
        $backend = (new MockBackend())->on(200, ['ok' => true]);
        $client = $backend->makeClient();
        foreach ([
            '/api/sessions/s1/..',
            '/api/sessions/.',
            '/api/sessions/s1/../api-keys',
            '/api/sessions/%2e%2e',
            '/api/sessions/%2E',
        ] as $path) {
            try {
                $client->request('GET', $path);
                $this->fail("Expected InvalidArgumentException for {$path}");
            } catch (\InvalidArgumentException $e) {
                $this->assertStringContainsString('dot path segment', $e->getMessage());
            }
        }
        $this->assertSame([], $backend->calls());
        $client->request('GET', '/api/sessions/s1/labels/a.b?x=/..');
        $this->assertCount(1, $backend->calls());
    }

    /**
     * A client that is dumped while a call is debugged must not write its bearer-equivalent key out.
     */
    public function testTheApiKeyDoesNotAppearWhenTheClientIsDumped(): void
    {
        $key = 'owa_k1_do_not_print';
        $client = (new MockBackend())->makeClient('http://localhost:2785', $key);

        $this->assertStringNotContainsString($key, print_r($client, true));
        ob_start();
        var_dump($client);
        $this->assertStringNotContainsString($key, (string) ob_get_clean());
        // The other ways a value is written out: an export, a cast, and what a framework dumper reads.
        $this->assertStringNotContainsString($key, var_export($client, true));
        $executor = (new \ReflectionObject($client))->getProperty('http')->getValue($client);
        $this->assertStringNotContainsString($key, var_export($executor, true));
        $this->assertStringNotContainsString($key, json_encode((array) $executor, JSON_PARTIAL_OUTPUT_ON_ERROR) ?: '');
        $this->assertStringNotContainsString($key, print_r((array) $executor, true));
        // and the key is still what goes out on the wire
        $backend = (new MockBackend())->on(200, []);
        $backend->makeClient('http://localhost:2785', $key)->request('GET', '/api/anything');
        $this->assertSame($key, $backend->lastCall()['headers']['x-api-key'] ?? null);
    }

    /**
     * A default header often carries the credential of a proxy in front of the gateway: it is held out of
     * the property table with the key, and only its name shows.
     */
    public function testDefaultHeaderValuesDoNotAppearWhenTheClientIsDumpedEither(): void
    {
        $secret = 'PROXYSECRET';
        $backend = (new MockBackend())->on(200, []);
        $client = new \OpenWA\Client([
            'baseUrl' => 'http://localhost:2785',
            'apiKey' => 'owa_k1_test',
            'httpClient' => $backend->httpClient(),
            'defaultHeaders' => ['CF-Access-Client-Secret' => $secret],
        ]);
        $executor = (new \ReflectionObject($client))->getProperty('http')->getValue($client);

        $this->assertStringNotContainsString($secret, print_r($client, true));
        $this->assertStringContainsString('CF-Access-Client-Secret', print_r($client, true));
        $this->assertStringNotContainsString($secret, var_export($client, true));
        $this->assertStringNotContainsString($secret, var_export($executor, true));
        $this->assertStringNotContainsString($secret, print_r((array) $executor, true));
        // and the value is still what goes out on the wire
        $client->request('GET', '/api/anything');
        $this->assertSame($secret, $backend->lastCall()['headers']['cf-access-client-secret'] ?? null);
    }

    /** A copy would have no key and no headers, since both belong to the object they were given to. */
    public function testAnExecutorCannotBeCloned(): void
    {
        $client = (new MockBackend())->makeClient();
        $executor = (new \ReflectionObject($client))->getProperty('http')->getValue($client);

        $this->expectException(\Error::class);
        $copy = clone $executor;
        $this->assertNotSame($executor, $copy);
    }

    public function testQueryParamsExtendAQueryAlreadyInThePath(): void
    {
        $backend = (new MockBackend())->on(200, [])->on(200, []);
        $client = $backend->makeClient();

        $client->request('GET', '/api/anything?a=1', ['b' => 2, 'skip' => null]);
        $this->assertSame('/api/anything', $backend->lastCall()['path']);
        $this->assertSame('a=1&b=2', $backend->lastCall()['query']);

        $client->request('GET', '/api/anything', ['q' => 'a b']);
        $this->assertSame('q=a%20b', $backend->lastCall()['query']);
    }

    /** @dataProvider fragmentQueries */
    public function testRawPathFragmentsDoNotAbsorbQueryParameters(
        string $path,
        array $query,
        string $expectedQuery,
        string $expectedFragment
    ): void {
        $mock = new \GuzzleHttp\Handler\MockHandler([new \GuzzleHttp\Psr7\Response(200, [], '[]')]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'https://fixture.invalid/gateway',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);
        $original = serialize([$path, $query]);

        $client->request('GET', $path, $query);

        $request = $mock->getLastRequest();
        $this->assertNotNull($request);
        $uri = $request->getUri();
        $this->assertSame('fixture.invalid', $uri->getHost());
        $this->assertSame('/gateway/api/sessions', $uri->getPath());
        $this->assertSame($expectedQuery, $uri->getQuery());
        $this->assertSame($expectedFragment, $uri->getFragment());
        $this->assertSame('/gateway/api/sessions' . ($expectedQuery === '' ? '' : '?' . $expectedQuery), $request->getRequestTarget());
        $this->assertSame('fixture-key', $request->getHeaderLine('X-API-Key'));
        $this->assertSame($original, serialize([$path, $query]));
    }

    public static function fragmentQueries(): array
    {
        return [
            'fragment' => ['/api/sessions#tab', ['limit' => 10], 'limit=10', 'tab'],
            'query and fragment' => ['/api/sessions?offset=0#tab', ['limit' => 10], 'offset=0&limit=10', 'tab'],
            'question mark in fragment' => ['/api/sessions#tab?fake=1', ['limit' => 10], 'limit=10', 'tab?fake=1'],
            'query without fragment' => ['/api/sessions?offset=0', ['limit' => 10], 'offset=0&limit=10', ''],
            'plain path' => ['/api/sessions', ['limit' => 10], 'limit=10', ''],
            'no additions' => ['/api/sessions#tab', [], '', 'tab'],
            'null omitted' => ['/api/sessions?offset=0#tab', ['limit' => null], 'offset=0', 'tab'],
            'encoded hashes' => ['/api/sessions?label=a%23b#tab', ['name' => 'x#y'], 'label=a%23b&name=x%23y', 'tab'],
            'empty fragment and zero values' => ['/api/sessions#', ['offset' => 0, 'active' => false, 'unused' => null], 'offset=0&active=false', ''],
        ];
    }

    public function testBooleanQueryParamsSerializeAsTrueAndFalseStrings(): void
    {
        $backend = (new MockBackend())->on(200, []);
        $client = $backend->makeClient();

        $client->request('GET', '/api/sessions/s1/messages', [
            'inlineMedia' => false,
            'includeDeleted' => true,
            'limit' => 0,
            'skip' => null,
        ]);

        $this->assertSame('inlineMedia=false&includeDeleted=true&limit=0', $backend->lastCall()['query']);
    }

    public function testEncodedIdentityHashesStayInThePath(): void
    {
        $mock = new \GuzzleHttp\Handler\MockHandler([new \GuzzleHttp\Psr7\Response(200, [], '{}')]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'https://fixture.invalid/gateway',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);

        $client->contacts->get('session#one', 'contact#two@c.us');

        $request = $mock->getLastRequest();
        $this->assertNotNull($request);
        $this->assertSame('fixture.invalid', $request->getUri()->getHost());
        $this->assertSame('/gateway/api/sessions/session%23one/contacts/contact%23two@c.us', $request->getRequestTarget());
        $this->assertSame('', $request->getUri()->getQuery());
        $this->assertSame('', $request->getUri()->getFragment());
    }

    public function testStrictArrayResourceCallsRejectEmptyAndScalarPayloads(): void
    {
        $responses = [
            new \GuzzleHttp\Psr7\Response(204),
            new \GuzzleHttp\Psr7\Response(200, [], ''),
            new \GuzzleHttp\Psr7\Response(200, [], 'null'),
            new \GuzzleHttp\Psr7\Response(200, [], '"ok"'),
        ];
        foreach ($responses as $response) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$response]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'http://localhost',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->sessions->get('sess-1');
                $this->fail('Expected OpenWAException for non-object 2xx payload');
            } catch (OpenWAException $e) {
                $this->assertStringContainsString('expected JSON object/array response', $e->getMessage());
            }
        }
    }

    public function testNullableArrayRejectsScalarWhileClientRequestAndVoidDeleteStayUnchanged(): void
    {
        $mock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Psr7\Response(200, [], '42'),
            new \GuzzleHttp\Psr7\Response(200, [], '"raw"'),
            new \GuzzleHttp\Psr7\Response(204),
        ]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'http://localhost',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);

        try {
            $client->webhooks->deliveryFailures();
            $this->fail('Expected OpenWAException for scalar JSON');
        } catch (OpenWAException $e) {
            $this->assertStringContainsString('expected JSON object/array response', $e->getMessage());
        }

        $this->assertSame('raw', $client->request('GET', '/api/raw'));
        $client->sessions->delete('sess-1');
    }

    public function testAuthRejectsScalarPayloadsAndAllowsEmptyOrObject(): void
    {
        $mock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Psr7\Response(200, [], '"ok"'),
            new \GuzzleHttp\Psr7\Response(204),
            new \GuzzleHttp\Psr7\Response(200, [], '{"valid":true,"role":"admin"}'),
        ]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'http://localhost',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);

        try {
            $client->auth();
            $this->fail('Expected OpenWAException for scalar auth payload');
        } catch (OpenWAException $e) {
            $this->assertStringContainsString('expected JSON object/array response', $e->getMessage());
        }

        $this->assertSame([], $client->auth());
        $this->assertSame(['valid' => true, 'role' => 'admin'], $client->auth());
    }

    public function testGuzzleExceptionsRedactQueryStringsAndCredentials(): void
    {
        $rawUrl = 'https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret&q=private#frag';
        $request = new \GuzzleHttp\Psr7\Request('GET', $rawUrl);
        $cases = [
            'connect' => new \GuzzleHttp\Exception\ConnectException(
                "cURL error 6: Could not resolve host: api.example.com (see https://curl.haxx.se) for {$rawUrl}",
                $request,
                null,
                ['errno' => 6]
            ),
            'request' => new \GuzzleHttp\Exception\RequestException(
                "Error completing request for {$rawUrl}",
                $request
            ),
        ];

        foreach ($cases as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);

            try {
                $client->request('GET', '/api/sessions?token=topsecret#frag', ['q' => 'private']);
                $this->fail("Expected exception for {$name}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertInstanceOf(get_class($failure), $e);
                foreach (['topsecret', 'private', 'proxyuser', 'proxypass', 'frag'] as $secret) {
                    $this->assertStringNotContainsString($secret, $e->getMessage(), "{$name} message leaked {$secret}");
                    $this->assertStringNotContainsString($secret, (string) $e->getRequest()->getUri(), "{$name} URI leaked {$secret}");
                }
                $this->assertStringContainsString('https://api.example.com/api/sessions', $e->getMessage());
                $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
            }
        }
    }

    public function testTruncatedResponseExceptionRedactsQueryStringsAndCredentials(): void
    {
        $mock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Psr7\Response(200, ['Content-Length' => '50'], '{"ok":true}'),
        ]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);

        try {
            $client->request('GET', '/api/sessions?token=topsecret#frag', ['q' => 'private']);
            $this->fail('Expected RequestException for truncated body');
        } catch (\GuzzleHttp\Exception\RequestException $e) {
            foreach (['topsecret', 'private', 'proxyuser', 'proxypass', 'frag'] as $secret) {
                $this->assertStringNotContainsString($secret, $e->getMessage());
                $this->assertStringNotContainsString($secret, (string) $e->getRequest()->getUri());
            }
            $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
        }
    }

    public function testTransferAndNetworkExceptionsRedactCredentialsQueriesAndProxySchemes(): void
    {
        $rawUrl = 'https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret&q=private#frag';
        $proxyUrl = 'socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f';
        $malformedUrl = 'http://baduser:p@ss@api.example.com:notaport/api/sessions?token=malformedsecret#badfrag';
        $request = new \GuzzleHttp\Psr7\Request('GET', $rawUrl);

        $cases = [];
        if (class_exists(\GuzzleHttp\Exception\NetworkException::class)) {
            $cases['network'] = new \GuzzleHttp\Exception\NetworkException(
                "Proxy via {$proxyUrl} failed for {$rawUrl} and {$malformedUrl}",
                $request
            );
        }
        if (class_exists(\GuzzleHttp\Exception\HandlerClosedException::class)) {
            $cases['handler_closed'] = new \GuzzleHttp\Exception\HandlerClosedException(
                "Handler closed via {$proxyUrl} for {$rawUrl}",
                $request
            );
        }
        if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
            $cases['transfer'] = new \GuzzleHttp\Exception\TransferException(
                "Transfer error via {$proxyUrl} for {$rawUrl} and {$malformedUrl}",
                $request
            );
        } else {
            $cases['transfer'] = new \GuzzleHttp\Exception\TransferException(
                "Transfer error via {$proxyUrl} for {$rawUrl} and {$malformedUrl}"
            );
        }

        foreach ($cases as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);

            try {
                $client->request('GET', '/api/sessions?token=topsecret#frag', ['q' => 'private']);
                $this->fail("Expected exception for {$name}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertSame(get_class($failure), get_class($e));
                foreach (['topsecret', 'private', 'proxyuser', 'proxypass', 'frag', 'socksuser', 'sockspass', 'hidden', 'baduser', 'p@ss', 'malformedsecret', 'badfrag'] as $secret) {
                    $this->assertStringNotContainsString($secret, $e->getMessage(), "{$name} message leaked {$secret}");
                }
                $this->assertStringContainsString('socks5h://proxy.internal:1080/tunnel', $e->getMessage());
                $this->assertStringContainsString('https://api.example.com/api/sessions', $e->getMessage());
                if (method_exists($e, 'getRequest')) {
                    $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
                }
            }
        }

        // Clean TransferException preserves original exception identity.
        $cleanRequest = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions');
        $cleanFailure = method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')
            ? new \GuzzleHttp\Exception\TransferException('Clean failure', $cleanRequest)
            : new \GuzzleHttp\Exception\TransferException('Clean failure');
        $mock = new \GuzzleHttp\Handler\MockHandler([$cleanFailure]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);
        try {
            $client->request('GET', '/api/sessions');
            $this->fail('Expected clean TransferException');
        } catch (\GuzzleHttp\Exception\TransferException $e) {
            $this->assertSame($cleanFailure, $e);
        }

        // TransferException / NetworkException elapsed past timeout maps to OpenWATimeoutException.
        $slowFailure = class_exists(\GuzzleHttp\Exception\NetworkException::class)
            ? new \GuzzleHttp\Exception\NetworkException('Silent network drop', $cleanRequest)
            : $cleanFailure;
        $handler = static function (\Psr\Http\Message\RequestInterface $req, array $options) use ($slowFailure): \GuzzleHttp\Promise\PromiseInterface {
            usleep(60_000);
            return \GuzzleHttp\Promise\Create::rejectionFor($slowFailure);
        };
        $slowClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'timeout' => 0.04,
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($handler)]),
        ]);
        try {
            $slowClient->request('GET', '/api/sessions');
            $this->fail('Expected OpenWATimeoutException');
        } catch (\OpenWA\Exceptions\OpenWATimeoutException $e) {
            $this->assertSame(0.04, $e->getTimeout());
        }
    }

    public function testValidationNonJsonAndTypeCheckErrorsStripQueryAndFragmentFromPath(): void
    {
        $backend = new MockBackend();
        $client = $backend->makeClient();

        // Missing leading slash with query/fragment and URL credentials.
        foreach (['api/sessions?token=topsecret#frag', 'https://u:p@evil.example/x?token=topsecret#frag'] as $badPath) {
            try {
                $client->request('GET', $badPath);
                $this->fail("Expected InvalidArgumentException for {$badPath}");
            } catch (\InvalidArgumentException $e) {
                foreach (['topsecret', 'frag', 'u:p'] as $secret) {
                    $this->assertStringNotContainsString($secret, $e->getMessage());
                }
            }
        }

        // Dot segment with query/fragment.
        try {
            $client->request('GET', '/api/sessions/../secret?token=topsecret#frag');
            $this->fail('Expected InvalidArgumentException for dot path');
        } catch (\InvalidArgumentException $e) {
            $this->assertStringNotContainsString('topsecret', $e->getMessage());
            $this->assertStringNotContainsString('frag', $e->getMessage());
        }

        // Non-JSON response, null for requestArray, scalar for requestArray and requestNullableArray.
        $mock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Psr7\Response(200, ['Content-Type' => 'text/html'], '<html>bad</html>'),
            new \GuzzleHttp\Psr7\Response(204),
            new \GuzzleHttp\Psr7\Response(200, ['Content-Type' => 'application/json'], '"scalar"'),
            new \GuzzleHttp\Psr7\Response(200, ['Content-Type' => 'application/json'], '42'),
        ]);
        $executor = new \OpenWA\Http\HttpExecutor(
            'http://localhost',
            'fixture-key',
            30.0,
            new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)])
        );

        $calls = [
            fn () => $executor->request('GET', '/api/sessions?token=topsecret#frag', [], null, null, false),
            fn () => $executor->requestArray('GET', '/api/sessions?token=topsecret#frag'),
            fn () => $executor->requestArray('GET', '/api/sessions?token=topsecret#frag'),
            fn () => $executor->requestNullableArray('GET', '/api/sessions?token=topsecret#frag'),
        ];
        foreach ($calls as $idx => $call) {
            try {
                $call();
                $this->fail("Expected OpenWAException for case {$idx}");
            } catch (OpenWAException $e) {
                $this->assertStringNotContainsString('topsecret', $e->getMessage());
                $this->assertStringNotContainsString('frag', $e->getMessage());
                $this->assertStringContainsString('GET /api/sessions', $e->getMessage());
            }
        }
    }

    public function testApiExceptionFormatsNonEnvelopeObjectsAndMixedListArraysAsJson(): void
    {
        $mock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Psr7\Response(503, ['Content-Type' => 'application/json'], '{"status":"error","details":{"db":"down"}}'),
            new \GuzzleHttp\Psr7\Response(400, ['Content-Type' => 'application/json'], '[{"field":"chatId","error":"invalid"}]'),
            new \GuzzleHttp\Psr7\Response(400, ['Content-Type' => 'application/json'], '{"statusCode":400,"message":["bad",{"detail":"x"},null,true,false,42]}'),
        ]);
        $client = new \OpenWA\Client([
            'baseUrl' => 'http://localhost',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
        ]);

        try {
            $client->health->ready();
            $this->fail('Expected 503 exception');
        } catch (\OpenWA\Exceptions\OpenWAApiException $e) {
            $this->assertStringContainsString('{"status":"error","details":{"db":"down"}}', $e->getMessage());
        }

        try {
            $client->request('POST', '/api/sessions/s1/messages/send-text');
            $this->fail('Expected 400 array exception');
        } catch (\OpenWA\Exceptions\OpenWAApiException $e) {
            $this->assertStringContainsString('{"field":"chatId","error":"invalid"}', $e->getMessage());
        }

        try {
            $client->request('POST', '/api/sessions/s1/messages/send-text');
            $this->fail('Expected 400 mixed list exception');
        } catch (\OpenWA\Exceptions\OpenWAApiException $e) {
            $this->assertStringContainsString('bad, {"detail":"x"}, null, true, false, 42', $e->getMessage());
        }
    }

    public function testHandlerContextSecretsAreRedactedEvenWhenMessageAndRequestUriAreClean(): void
    {
        $cleanReq = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions');
        $dirtyCtx = [
            'errno' => 6,
            'url' => 'https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret#frag',
            'redirect_url' => 'https://rediruser:redirpass@target.example.com/cb?code=redirsecret#rfrag',
            'error' => 'Could not resolve proxy socks5h://socksuser:sockspass@proxy.internal:1080/p?auth=hidden',
            'nested' => [
                'url' => 'https://nesteduser:nestedpass@inner.example.com/x?secret=nestedsecret',
                'note' => 'via http://noteuser:notepass@note.example.com/n?k=notesecret',
            ],
        ];
        $secrets = [
            'proxyuser', 'proxypass', 'topsecret', 'frag',
            'rediruser', 'redirpass', 'redirsecret', 'rfrag',
            'socksuser', 'sockspass', 'hidden',
            'nesteduser', 'nestedpass', 'nestedsecret',
            'noteuser', 'notepass', 'notesecret',
        ];

        // Verify sanitizeHandlerContext directly on both Guzzle 7 and Guzzle 8.
        $sanitizeCtx = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'sanitizeHandlerContext');
        [$cleanCtx, $changed] = $sanitizeCtx->invoke(null, $dirtyCtx, '');
        $this->assertTrue($changed);
        $encodedDirect = (string) json_encode($cleanCtx);
        foreach ($secrets as $secret) {
            $this->assertStringNotContainsString($secret, $encodedDirect, "sanitizeHandlerContext leaked {$secret}");
        }
        $this->assertSame('https://api.example.com/api/sessions', $cleanCtx['url']);
        $this->assertSame('https://target.example.com/cb', $cleanCtx['redirect_url']);
        $this->assertStringContainsString('socks5h://proxy.internal:1080/p', $cleanCtx['error']);
        $this->assertSame('https://inner.example.com/x', $cleanCtx['nested']['url']);
        $this->assertSame('via http://note.example.com/n', $cleanCtx['nested']['note']);

        [, $cleanChanged] = $sanitizeCtx->invoke(null, $cleanCtx, '');
        $this->assertFalse($cleanChanged);

        // Verify ConnectException and RequestException reconstruct when only handlerContext is dirty.
        if (method_exists(\GuzzleHttp\Exception\ConnectException::class, 'getHandlerContext')) {
            $cases = [
                'connect_ctx_only' => new \GuzzleHttp\Exception\ConnectException('Clean connect message', $cleanReq, null, $dirtyCtx),
                'request_ctx_only' => new \GuzzleHttp\Exception\RequestException('Clean request message', $cleanReq, null, null, $dirtyCtx),
            ];
        } else {
            $cases = [
                'connect_ctx_only' => new class('Clean connect message', $cleanReq, $dirtyCtx) extends \GuzzleHttp\Exception\ConnectException {
                    /** @var array<mixed> */
                    private array $ctx;

                    /** @param array<mixed> $ctx */
                    public function __construct(string $message, \Psr\Http\Message\RequestInterface $request, array $ctx)
                    {
                        parent::__construct($message, $request);
                        $this->ctx = $ctx;
                    }

                    /** @return array<mixed> */
                    public function getHandlerContext(): array
                    {
                        return $this->ctx;
                    }
                },
                'request_ctx_only' => new class('Clean request message', $cleanReq, $dirtyCtx) extends \GuzzleHttp\Exception\RequestException {
                    /** @var array<mixed> */
                    private array $ctx;

                    /** @param array<mixed> $ctx */
                    public function __construct(string $message, \Psr\Http\Message\RequestInterface $request, array $ctx)
                    {
                        parent::__construct($message, $request);
                        $this->ctx = $ctx;
                    }

                    /** @return array<mixed> */
                    public function getHandlerContext(): array
                    {
                        return $this->ctx;
                    }
                },
            ];
        }

        foreach ($cases as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);

            try {
                $client->request('GET', '/api/sessions');
                $this->fail("Expected exception for {$name}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertNotSame($failure, $e, "{$name} should reconstruct exception when handlerContext has secrets");
                if (method_exists($e, 'getHandlerContext')) {
                    $ctx = $e->getHandlerContext();
                    $encoded = (string) json_encode($ctx);
                    foreach ($secrets as $secret) {
                        $this->assertStringNotContainsString($secret, $encoded, "{$name} handlerContext leaked {$secret}");
                    }
                    $this->assertSame('https://api.example.com/api/sessions', $ctx['url']);
                    $this->assertSame('https://target.example.com/cb', $ctx['redirect_url']);
                    $this->assertStringContainsString('socks5h://proxy.internal:1080/p', $ctx['error']);
                    $this->assertSame('https://inner.example.com/x', $ctx['nested']['url']);
                    $this->assertSame('via http://note.example.com/n', $ctx['nested']['note']);
                }
            }
        }
    }

    public function testCustomExceptionSubclassesWithNonPublicOrIncompatibleConstructorsFallBackCleanly(): void
    {
        $rawUrl = 'https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret#frag';
        $dirtyReq = new \GuzzleHttp\Psr7\Request('GET', $rawUrl);
        $resp = new \GuzzleHttp\Psr7\Response(502, [], 'bad gateway');

        // 1. TransferException subclass with private constructor falls back cleanly to TransferException.
        $privateTransfer = \OpenWA\Tests\Fixtures\NonPublicTransferException::create("boom {$rawUrl}", $dirtyReq);

        // 2. TransferException subclass with extra required constructor parameter falls back cleanly.
        $extraRequiredTransfer = new class("boom {$rawUrl}", 'required-tag') extends \GuzzleHttp\Exception\TransferException {
            public string $tag;

            public function __construct(string $message, string $tag)
            {
                $this->tag = $tag;
                if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
                    parent::__construct($message, new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com'));
                } else {
                    parent::__construct($message);
                }
            }
        };

        foreach (['private_transfer' => $privateTransfer, 'extra_required_transfer' => $extraRequiredTransfer] as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions?token=topsecret#frag');
                $this->fail("Expected TransferException for {$name}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertSame(\GuzzleHttp\Exception\TransferException::class, get_class($e));
                foreach (['proxyuser', 'proxypass', 'topsecret', 'frag'] as $secret) {
                    $this->assertStringNotContainsString($secret, $e->getMessage(), "{$name} leaked {$secret}");
                }
                $this->assertStringContainsString('https://api.example.com/api/sessions', $e->getMessage());
            }
        }

        // 3. Request-bearing TransferException subclass with optional non-nullable 3rd arg reconstructs with 2 args.
        $optionalNonNullTransfer = new class("boom {$rawUrl}", $dirtyReq, 'custom') extends \GuzzleHttp\Exception\TransferException {
            private \Psr\Http\Message\RequestInterface $req;
            public string $tag;

            public function __construct(string $message, \Psr\Http\Message\RequestInterface $request, string $tag = 'default')
            {
                $this->req = $request;
                $this->tag = $tag;
                if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
                    parent::__construct($message, $request);
                } else {
                    parent::__construct($message);
                }
            }

            public function getRequest(): \Psr\Http\Message\RequestInterface
            {
                return $this->req;
            }
        };
        $mockOpt = new \GuzzleHttp\Handler\MockHandler([$optionalNonNullTransfer]);
        $clientOpt = new \OpenWA\Client([
            'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockOpt)]),
        ]);
        try {
            $clientOpt->request('GET', '/api/sessions?token=topsecret#frag');
            $this->fail('Expected reconstructed custom TransferException');
        } catch (\GuzzleHttp\Exception\TransferException $e) {
            $this->assertSame(get_class($optionalNonNullTransfer), get_class($e));
            $this->assertSame('default', $e->tag);
            $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
            foreach (['proxyuser', 'proxypass', 'topsecret', 'frag'] as $secret) {
                $this->assertStringNotContainsString($secret, $e->getMessage());
            }
        }

        // 4. RequestException (and Guzzle 7 BadResponseException) subclasses with private or incompatible constructors fall back to RequestException.
        $reqCases = [
            'private_request' => \OpenWA\Tests\Fixtures\NonPublicRequestException::make("bad req {$rawUrl}", $dirtyReq),
            'extra_required_request' => new class("bad req {$rawUrl}", $dirtyReq, 'must-provide') extends \GuzzleHttp\Exception\RequestException {
                public string $extra;

                public function __construct(string $message, \Psr\Http\Message\RequestInterface $request, string $extra)
                {
                    $this->extra = $extra;
                    if (method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')) {
                        parent::__construct($message, $request);
                    } else {
                        parent::__construct($message, $request, 0, null);
                    }
                }
            },
        ];
        if (method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')) {
            $reqCases['private_bad_resp'] = \OpenWA\Tests\Fixtures\NonPublicBadResponseException::make(
                "bad resp {$rawUrl}",
                $dirtyReq,
                $resp,
                ['url' => $rawUrl]
            );
            $reqCases['extra_required_bad_resp'] = new class("bad resp {$rawUrl}", $dirtyReq, $resp, 'must-provide') extends \GuzzleHttp\Exception\BadResponseException {
                public string $extra;

                public function __construct(
                    string $message,
                    \Psr\Http\Message\RequestInterface $request,
                    \Psr\Http\Message\ResponseInterface $response,
                    string $extra
                ) {
                    $this->extra = $extra;
                    parent::__construct($message, $request, $response);
                }
            };
        }

        foreach ($reqCases as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://proxyuser:proxypass@api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions?token=topsecret#frag');
                $this->fail("Expected RequestException fallback for {$name}");
            } catch (\GuzzleHttp\Exception\RequestException $e) {
                $this->assertSame(\GuzzleHttp\Exception\RequestException::class, get_class($e));
                $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
                foreach (['proxyuser', 'proxypass', 'topsecret', 'frag'] as $secret) {
                    $this->assertStringNotContainsString($secret, $e->getMessage(), "{$name} leaked {$secret}");
                }
                if (method_exists($e, 'getHandlerContext')) {
                    $encoded = (string) json_encode($e->getHandlerContext());
                    foreach (['proxyuser', 'proxypass', 'topsecret', 'frag'] as $secret) {
                        $this->assertStringNotContainsString($secret, $encoded, "{$name} ctx leaked {$secret}");
                    }
                }
            }
        }
    }

    public function testAdjacentAndNestedUrlsAreRedactedWithoutTruncatingQueryCommas(): void
    {
        $cases = [
            'https://u:p@h/a,https://u2:p2@h2/b' => 'https://h/a,https://h2/b',
            'https://u:p@h/a;https://u2:p2@h2/b' => 'https://h/a;https://h2/b',
            '[https://u:p@h/a,https://u2:p2@h2/b]' => '[https://h/a,https://h2/b]',
            'http://http://u:p@h/a' => 'http://http://h/a',
            'http://http://u:p@h/a?s=1' => 'http://http://h/a',
            'https://h/proxy/https://u:p@t/b' => 'https://h/proxy/https://t/b',
            'https://u:p@h/a?tokens=secret1,secret2' => 'https://h/a',
            'https://u:p@h/a?next=https://u2:p2@h2/b&x=1' => 'https://h/a',
            'https://u:p@h/a#https://u2:p2@h2/b' => 'https://h/a',
            'http://[::1]:8080,https://u2:p2@h2/b' => 'http://[::1]:8080,https://h2/b',
        ];
        $cleanReq = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions');

        foreach ($cases as $input => $expected) {
            $mock = new \GuzzleHttp\Handler\MockHandler([
                new \GuzzleHttp\Exception\ConnectException($input, $cleanReq),
            ]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions');
                $this->fail("Expected ConnectException for {$input}");
            } catch (\GuzzleHttp\Exception\ConnectException $e) {
                $this->assertSame($expected, $e->getMessage(), "Failed redacting {$input}");
            }
        }
    }

    public function testExtendedQueryAndEmbeddedSeparatorsAreRedactedWithoutLeakingSecrets(): void
    {
        $redactMsg = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'redactMessageUrls');
        $this->assertSame(
            'redirect http://host/api',
            $redactMsg->invoke(null, 'redirect http://host/api?limit=10&token=SECRET', 'http://host/api?limit=10')
        );
        $this->assertSame(
            'Invalid URI: https://my host:2785/api',
            $redactMsg->invoke(
                null,
                'Invalid URI: https://u:p@my host:2785/api?limit=10&token=SECRET',
                'https://u:p@my host:2785/api?limit=10'
            )
        );

        $cases = [
            ['err http://u1:p1@h1/foo/://bar?secret=1', ['u1:p1', 'secret=1']],
            ['err http://u1:p1@h1/foo/://u2:p2@h2/bar?secret=1', ['u1:p1', 'u2:p2', 'secret=1']],
            ['err https://://user:pw@host/a?secret=1', ['user:pw', 'secret=1']],
            ['err http://123://user:pw@host/a?secret=1', ['user:pw', 'secret=1']],
            ['proxy http://user:my_SECRET_pw://b@host/path?s=1 failed', ['my_SECRET_pw', 's=1', 'user:']],
            ['proxy http://user:pw://b@host/path?s=1 failed', ['user:pw', 's=1']],
            ['https://u1:p1@h1/a,https://u2:p2@h2/b', ['u1:p1', 'u2:p2']],
            ['http://http://u:p@h/a?s=1', ['u:p', 's=1']],
            ['https://h/a?tokens=s1,s2', ['tokens', 's1', 's2']],
        ];
        foreach ($cases as [$input, $forbidden]) {
            $out = (string) $redactMsg->invoke(null, $input, '');
            foreach ($forbidden as $secret) {
                $this->assertStringNotContainsString($secret, $out, "{$input} leaked {$secret} in {$out}");
            }
        }
        $this->assertSame(
            'err http://h/api/sessions/s1/contacts/628123@c.us',
            $redactMsg->invoke(null, 'err http://h/api/sessions/s1/contacts/628123@c.us', '')
        );
    }

    public function testPreviousExceptionChainsAndTransferHandlerContextAreSanitized(): void
    {
        $cleanReq = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions');
        $dirtyPrev = new \RuntimeException('proxy socks5h://su:sp@proxy.local:1080/p?token=topsecret refused');
        $nestedDirtyPrev = new \RuntimeException('clean middle', 0, $dirtyPrev);

        $cases = [
            'connect_dirty_prev' => new \GuzzleHttp\Exception\ConnectException('Clean connect', $cleanReq, $nestedDirtyPrev),
            'request_dirty_prev' => method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')
                ? new \GuzzleHttp\Exception\RequestException('Clean request', $cleanReq, null, $nestedDirtyPrev)
                : new \GuzzleHttp\Exception\RequestException('Clean request', $cleanReq, 0, $nestedDirtyPrev),
            'transfer_dirty_prev' => method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')
                ? new \GuzzleHttp\Exception\TransferException('Clean transfer', $cleanReq, 0, $nestedDirtyPrev)
                : new \GuzzleHttp\Exception\TransferException('Clean transfer', 0, $nestedDirtyPrev),
        ];

        foreach ($cases as $name => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions');
                $this->fail("Expected exception for {$name}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertNotSame($failure, $e, "{$name} must reconstruct when previous chain is dirty");
                $this->assertNull($e->getPrevious(), "{$name} must drop dirty previous chain");
            }
        }

        // Custom TransferException carrying dirty getHandlerContext() is reconstructed without leaking context.
        $dirtyTransferCtx = new class('Clean transfer', ['url' => 'https://u:SECRET@proxy.local/a?k=1']) extends \GuzzleHttp\Exception\TransferException {
            /** @var array<mixed> */
            private array $ctx;

            /** @param array<mixed> $ctx */
            public function __construct(string $message, array $ctx)
            {
                $this->ctx = $ctx;
                if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
                    parent::__construct($message, new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions'));
                } else {
                    parent::__construct($message);
                }
            }

            /** @return array<mixed> */
            public function getHandlerContext(): array
            {
                return $this->ctx;
            }
        };
        $mockTransfer = new \GuzzleHttp\Handler\MockHandler([$dirtyTransferCtx]);
        $clientTransfer = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockTransfer)]),
        ]);
        try {
            $clientTransfer->request('GET', '/api/sessions');
            $this->fail('Expected TransferException');
        } catch (\GuzzleHttp\Exception\TransferException $e) {
            $this->assertNotSame($dirtyTransferCtx, $e);
            $this->assertSame(\GuzzleHttp\Exception\TransferException::class, get_class($e));
        }
    }

    public function testKeepsCleanPreviousExceptionWhenOnlyUriOrMessageIsRedacted(): void
    {
        $dirtyReq = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions?limit=5');
        $cleanPrev = new \RuntimeException('cert');

        $connectMock = new \GuzzleHttp\Handler\MockHandler([
            new \GuzzleHttp\Exception\ConnectException('refused', $dirtyReq, $cleanPrev),
        ]);
        $connectClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($connectMock)]),
        ]);
        try {
            $connectClient->request('GET', '/api/sessions', ['limit' => 5]);
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
            $this->assertSame($cleanPrev, $e->getPrevious());
        }

        $reqEx = method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')
            ? new \GuzzleHttp\Exception\RequestException('failed https://u:SECRET@proxy.local/a?k=1', $dirtyReq, null, $cleanPrev)
            : new \GuzzleHttp\Exception\RequestException('failed https://u:SECRET@proxy.local/a?k=1', $dirtyReq, 0, $cleanPrev);
        $reqMock = new \GuzzleHttp\Handler\MockHandler([$reqEx]);
        $reqClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($reqMock)]),
        ]);
        try {
            $reqClient->request('GET', '/api/sessions', ['limit' => 5]);
            $this->fail('Expected RequestException');
        } catch (\GuzzleHttp\Exception\RequestException $e) {
            $this->assertStringNotContainsString('SECRET', $e->getMessage());
            $this->assertSame($cleanPrev, $e->getPrevious());
        }

        $transferEx = method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')
            ? new \GuzzleHttp\Exception\TransferException('failed https://u:SECRET@proxy.local/a?k=1', $dirtyReq, 0, $cleanPrev)
            : new \GuzzleHttp\Exception\TransferException('failed https://u:SECRET@proxy.local/a?k=1', 0, $cleanPrev);
        $transferMock = new \GuzzleHttp\Handler\MockHandler([$transferEx]);
        $transferClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($transferMock)]),
        ]);
        try {
            $transferClient->request('GET', '/api/sessions', ['limit' => 5]);
            $this->fail('Expected TransferException');
        } catch (\GuzzleHttp\Exception\TransferException $e) {
            $this->assertStringNotContainsString('SECRET', $e->getMessage());
            $this->assertSame($cleanPrev, $e->getPrevious());
        }
    }

    public function testSanitizeHandlerContextHandlesPrefixedUrlsUrisStringablesAndCycles(): void
    {
        $sanitizeCtx = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'sanitizeHandlerContext');
        $uri = new \GuzzleHttp\Psr7\Uri('https://uriuser:uripass@api.example.com/p?tok=urisecret#ufrag');
        $stringable = new class('proxy https://suser:spass@proxy.local:8080/a?k=ssecret') implements \Stringable {
            public function __construct(private string $text)
            {
            }

            public function __toString(): string
            {
                return $this->text;
            }
        };
        $cleanStringable = new class('retry? later') implements \Stringable {
            public function __construct(private string $text)
            {
            }

            public function __toString(): string
            {
                return $this->text;
            }
        };

        $ctx = [
            'url' => 'proxy https://u:SECRET@proxy.local:8080/a?k=1',
            'redirect_url' => 'target https://r:RSECRET@redir.local/b?c=2',
            'uri' => $uri,
            'stringable' => $stringable,
            'clean_stringable' => $cleanStringable,
        ];
        [$clean, $changed] = $sanitizeCtx->invoke(null, $ctx, '');
        $this->assertTrue($changed);
        $this->assertSame('proxy https://proxy.local:8080/a', $clean['url']);
        $this->assertSame('target https://redir.local/b', $clean['redirect_url']);
        $this->assertInstanceOf(\Psr\Http\Message\UriInterface::class, $clean['uri']);
        $this->assertSame('https://api.example.com/p', (string) $clean['uri']);
        $this->assertSame('proxy https://proxy.local:8080/a', $clean['stringable']);
        $this->assertSame($cleanStringable, $clean['clean_stringable']);

        // Cyclic reference array terminates safely at depth cap instead of overflowing the stack.
        $cyclic = ['url' => 'https://u:SECRET@proxy.local/a?k=1'];
        $cyclic['self'] = &$cyclic;
        [$cleanCyclic, $cyclicChanged] = $sanitizeCtx->invoke(null, $cyclic, '');
        $this->assertTrue($cyclicChanged);
        $this->assertSame('https://proxy.local/a', $cleanCyclic['url']);
        $encoded = (string) json_encode($cleanCyclic);
        $this->assertStringNotContainsString('SECRET', $encoded);
        $this->assertStringContainsString('[redacted]', $encoded);
    }

    public function testTimeoutValidationRejectsNegativeAndNanAndNormalizesInf(): void
    {
        foreach ([-1, -0.5, -INF, NAN, '5', true] as $badTimeout) {
            try {
                new \OpenWA\Client([
                    'baseUrl' => 'http://localhost:2785',
                    'apiKey' => 'fixture-key',
                    'timeout' => $badTimeout,
                ]);
                $this->fail('Expected OpenWAException for invalid Client timeout');
            } catch (OpenWAException $e) {
                $this->assertStringContainsString('timeout', $e->getMessage());
            }
        }

        foreach ([-1.0, -INF, NAN] as $badFloat) {
            try {
                new \OpenWA\Http\HttpExecutor('http://localhost:2785', 'fixture-key', $badFloat);
                $this->fail('Expected OpenWAException for invalid HttpExecutor timeout');
            } catch (OpenWAException $e) {
                $this->assertStringContainsString('timeout', $e->getMessage());
            }
        }

        // INF normalizes to 0.0 (no timeout) in both Client and HttpExecutor.
        $capturedOptions = null;
        $handler = static function (\Psr\Http\Message\RequestInterface $req, array $options) use (&$capturedOptions): \GuzzleHttp\Promise\PromiseInterface {
            $capturedOptions = $options;
            return \GuzzleHttp\Promise\Create::promiseFor(new \GuzzleHttp\Psr7\Response(200, [], '[]'));
        };
        $client = new \OpenWA\Client([
            'baseUrl' => 'http://localhost:2785',
            'apiKey' => 'fixture-key',
            'timeout' => INF,
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($handler)]),
        ]);
        $client->request('GET', '/api/sessions');
        $this->assertSame(0.0, $capturedOptions['timeout'] ?? null);
    }

    public function testDelimiterRawUrlsOpaqueSchemesUtf8HandlerContextOuterUriAndThrowingConstructors(): void
    {
        $redactMsg = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'redactMessageUrls');
        $redactUrl = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'redactUrl');
        $sanitizeCtx = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'sanitizeHandlerContext');

        // Delimiter-bearing rawUrl suffixes and subpaths with additional delimiters.
        $this->assertSame(
            'err http://host/api/items(1)',
            $redactMsg->invoke(null, 'err http://host/api/items(1)?token=SECRET', 'http://host/api/items(1)')
        );
        $this->assertSame(
            'err http://host/api/items(1)/sub',
            $redactMsg->invoke(null, 'err http://host/api/items(1)/sub?token=SECRET', 'http://host/api/items(1)')
        );
        $this->assertSame(
            'err http://host/a(1)/b(2)',
            $redactMsg->invoke(null, 'err http://u:SECRET@host/a(1)/b(2)?k=SECRET2', 'http://u:SECRET@host/a(1)')
        );
        $this->assertSame(
            'http://example.com,https://h2/b',
            $redactMsg->invoke(null, 'http://u:p@example.com,https://u2:p2@h2/b?s=1', '')
        );

        // Opaque, relative-path, and non-RFC-scheme strings containing "://".
        $opaqueCases = [
            ['mailto:foo://user:SECRET@evil.com/x?q=1', 'mailto:foo://evil.com/x'],
            ['foo/bar://user:SECRET@evil.com/x?q=1', 'foo/bar://evil.com/x'],
            ['bad_scheme://user:SECRET@evil.com/x?q=1', 'bad_scheme://evil.com/x'],
            ['123://user:SECRET@evil.com/x?q=1', '123://evil.com/x'],
            ['foo_://u:LEAKME@proxy.local/a?k=1', 'foo_://proxy.local/a'],
        ];
        foreach ($opaqueCases as [$raw, $expected]) {
            $out = (string) $redactUrl->invoke(null, $raw);
            $this->assertSame($expected, $out, $raw);
            $this->assertStringNotContainsString('SECRET', $out);
            $this->assertStringNotContainsString('LEAKME', $out);
        }

        // UTF-8 bytes in 0x80..0x9F / 0xAD survive redactUrl without parse_url corruption.
        $this->assertSame(
            "https://example.com/\xe2\x82\xac",
            $redactUrl->invoke(null, "https://u:SECRET@example.com/\xe2\x82\xac?q=1")
        );
        $this->assertSame(
            "https://example.com/caf\xc3\xa9",
            $redactUrl->invoke(null, "https://u:SECRET@example.com/caf\xc3\xa9?q=1")
        );
        $this->assertSame(
            "https://example.com/\xc2\xad",
            $redactUrl->invoke(null, "https://u:SECRET@example.com/\xc2\xad?q=1")
        );

        // Handler context: non-RFC scheme url, RequestInterface, stdClass + cyclic objects, branching ref cycles, throwing Stringable.
        $cyclicObj = new \stdClass();
        $cyclicObj->url = 'https://u:SECRET@proxy.local/obj?k=1';
        $cyclicObj->self = $cyclicObj;

        $customObj = new class('https://u:SECRET@proxy.local/custom?k=2') {
            public string $endpoint;
            public function __construct(string $endpoint)
            {
                $this->endpoint = $endpoint;
            }
        };

        $throwingStringable = new class implements \Stringable {
            public function __toString(): string
            {
                throw new \RuntimeException('broken stringable');
            }
        };

        $branchCycle = ['url' => 'https://u:SECRET@proxy.local/branch?k=1'];
        $branchCycle['a'] = &$branchCycle;
        $branchCycle['b'] = &$branchCycle;

        $ctx = [
            'url' => 'foo_://u:LEAKME@proxy.local/a?k=1',
            'req' => new \GuzzleHttp\Psr7\Request('GET', 'https://u:SECRET@api.example.com/p?tok=1#f'),
            'obj' => $cyclicObj,
            'custom' => $customObj,
            'broken' => $throwingStringable,
            'branch' => $branchCycle,
        ];
        [$cleanCtx, $changed] = $sanitizeCtx->invoke(null, $ctx, '');
        $this->assertTrue($changed);
        $this->assertSame('foo_://proxy.local/a', $cleanCtx['url']);
        $this->assertInstanceOf(\Psr\Http\Message\RequestInterface::class, $cleanCtx['req']);
        $this->assertSame('https://api.example.com/p', (string) $cleanCtx['req']->getUri());
        $this->assertInstanceOf(\stdClass::class, $cleanCtx['obj']);
        $this->assertSame('https://proxy.local/obj', $cleanCtx['obj']->url);
        $this->assertSame('[redacted]', $cleanCtx['obj']->self);
        $this->assertSame('https://proxy.local/custom', $cleanCtx['custom']->endpoint);
        $this->assertSame('[redacted]', $cleanCtx['broken']);
        $this->assertSame('https://proxy.local/branch', $cleanCtx['branch']['url']);
        $encoded = (string) json_encode($cleanCtx);
        $this->assertStringNotContainsString('SECRET', $encoded);
        $this->assertStringNotContainsString('LEAKME', $encoded);

        // Outer Request URI carrying an embedded URL in path is redacted on Connect/Request/Transfer exceptions.
        $embeddedReq = new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/proxy/https://u:SECRET@target.local/x');
        $outerCases = [
            'connect' => new \GuzzleHttp\Exception\ConnectException('Clean message', $embeddedReq),
            'request' => method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')
                ? new \GuzzleHttp\Exception\RequestException('Clean message', $embeddedReq)
                : new \GuzzleHttp\Exception\RequestException('Clean message', $embeddedReq, 0),
        ];
        if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
            $outerCases['transfer'] = new \GuzzleHttp\Exception\TransferException('Clean message', $embeddedReq, 0);
        } else {
            $outerCases['transfer'] = new class('Clean message', $embeddedReq) extends \GuzzleHttp\Exception\TransferException {
                public function __construct(string $message, private \Psr\Http\Message\RequestInterface $req)
                {
                    parent::__construct($message);
                }
                public function getRequest(): \Psr\Http\Message\RequestInterface
                {
                    return $this->req;
                }
            };
        }

        foreach ($outerCases as $label => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions');
                $this->fail("Expected exception for {$label}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertNotSame($failure, $e, "{$label} should be reconstructed");
                $uriStr = (string) $e->getRequest()->getUri();
                $this->assertStringNotContainsString('SECRET', $uriStr, "{$label} leaked embedded URI secret");
                $this->assertSame('https://api.example.com/proxy/https://target.local/x', $uriStr);
            }
        }

        // Throwing subclass constructors fall back cleanly instead of escaping.
        $dirtyReq = new \GuzzleHttp\Psr7\Request('GET', 'https://u:SECRET@api.example.com/api/sessions?token=topsecret');
        $resp = new \GuzzleHttp\Psr7\Response(502, [], 'bad gateway');
        $throwingTransfer = new class('boom https://u:SECRET@api.example.com/p?k=1', 0, null, true) extends \GuzzleHttp\Exception\TransferException {
            public function __construct(string $message, int $code = 0, ?\Throwable $previous = null, bool $allow = false)
            {
                if (!$allow) {
                    throw new \RuntimeException('ctor boom');
                }
                if (method_exists(\GuzzleHttp\Exception\TransferException::class, 'getRequest')) {
                    parent::__construct($message, new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions'), $code, $previous);
                } else {
                    parent::__construct($message, $code, $previous);
                }
            }
        };
        $throwingCases = ['transfer' => $throwingTransfer];
        if (method_exists(\GuzzleHttp\Exception\RequestException::class, 'getResponse')) {
            $throwingCases['bad_resp'] = new class('bad https://u:SECRET@api.example.com/p?k=1', $dirtyReq, $resp, null, [], true) extends \GuzzleHttp\Exception\BadResponseException {
                /** @param array<mixed> $handlerContext */
                public function __construct(
                    string $message,
                    \Psr\Http\Message\RequestInterface $request,
                    \Psr\Http\Message\ResponseInterface $response,
                    ?\Throwable $previous = null,
                    array $handlerContext = [],
                    bool $allow = false
                ) {
                    if (!$allow) {
                        throw new \InvalidArgumentException('bad resp ctor boom');
                    }
                    parent::__construct($message, $request, $response, $previous, $handlerContext);
                }
            };
        }
        foreach ($throwingCases as $label => $failure) {
            $mock = new \GuzzleHttp\Handler\MockHandler([$failure]);
            $client = new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'fixture-key',
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock)]),
            ]);
            try {
                $client->request('GET', '/api/sessions');
                $this->fail("Expected fallback exception for {$label}");
            } catch (\GuzzleHttp\Exception\TransferException $e) {
                $this->assertStringNotContainsString('SECRET', $e->getMessage(), "{$label} leaked SECRET");
            }
        }
    }

    public function testSchemeLessProtoRelMultiSlashSubDelimsPrivatePropsCallabilityAndGuzzleInvalidExceptions(): void
    {
        $redactMsg = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'redactMessageUrls');
        $redactUrl = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'redactUrl');
        $sanitizeCtx = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'sanitizeHandlerContext');
        $sanitizeReq = new \ReflectionMethod(\OpenWA\Http\HttpExecutor::class, 'sanitizeRequest');

        $messageCases = [
            ['err ://user:SECRET@host/a?token=1', 'err ://host/a'],
            ['err 123://user:SECRET@host/a?token=1', 'err 123://host/a'],
            ['err foo_://user:SECRET@host/a?token=1', 'err foo_://host/a'],
            ['err ://', 'err ://'],
            ['//user:SECRET@api.example/v1?token=1#frag', '//api.example/v1'],
            [
                'parse "//user:secretpass@api.example:badport/api/sessions?token=SECRET": invalid port',
                'parse "//api.example:badport/api/sessions": invalid port',
            ],
            ['redirect //api.example/v1?token=SECRET#frag', 'redirect //api.example/v1'],
            ['https:///user:SECRET@api.example/v1?token=1#frag', 'https:///api.example/v1'],
            ['https://///user:SECRET@api.example:badport/v1?token=1', 'https://///api.example:badport/v1'],
            ['https://u1:p1@h1/a,//u2:p2@h2/b?s=1', 'https://h1/a,//h2/b'],
            ['// this is a comment ? keep @ keep', '// this is a comment ? keep @ keep'],
            ['//plain/path/628123@c.us', '//plain/path/628123@c.us'],
            ["err https://user:p(a)s's@api.example.com/v1?token=SECRET", 'err https://api.example.com/v1'],
            ['err https://user:p)ss@api.example.com/v1?token=SECRET', 'err https://api.example.com/v1'],
            ["err (https://user:p(a)s's@api.example.com/v1?token=SECRET)", 'err (https://api.example.com/v1)'],
            ['err (https://user:p(a)s@api.example.com)', 'err (https://api.example.com)'],
            ["err 'https://user:p(1)@api.example.com'", "err 'https://api.example.com'"],
            ['err (https://api.example.com)@after', 'err (https://api.example.com)@after'],
            ["err 'https://api.example.com'@after", "err 'https://api.example.com'@after"],
        ];
        foreach ($messageCases as [$input, $expected]) {
            $this->assertSame($expected, $redactMsg->invoke(null, $input, ''), "Failed message case: {$input}");
        }

        $rawCases = [
            ['//user:SECRET@host:8080/p?k=1#f', '//host:8080/p'],
            ['//user:p@ss@host:badport/p?k=1', '//host:badport/p'],
            ['https:///user:SECRET@host/p?k=1#f', 'https:///host/p'],
            ['https://///user:SECRET@host:badport/p?k=1', 'https://///host:badport/p'],
        ];
        foreach ($rawCases as [$raw, $expected]) {
            $this->assertSame($expected, $redactUrl->invoke(null, $raw), "Failed raw URL case: {$raw}");
        }

        // Repeated delimiter-bearing scheme-less rawUrl strips trailing query (step-count scaling is checked in RedactionVectorsTest.php).
        $repeated = str_repeat('/a(1)', 4000);
        $gotRep = (string) $redactMsg->invoke(null, $repeated . '?token=SECRET', '/a(1)');
        $this->assertStringNotContainsString('SECRET', $gotRep);
        $this->assertSame($repeated, $gotRep);

        // sanitizeRequest and sanitizeHandlerContext redact custom UriInterface and // or :// values unconditionally.
        $customUri = new class implements \Psr\Http\Message\UriInterface {
            public function getScheme(): string { return ''; }
            public function getAuthority(): string { return ''; }
            public function getUserInfo(): string { return ''; }
            public function getHost(): string { return ''; }
            public function getPort(): ?int { return null; }
            public function getPath(): string { return ''; }
            public function getQuery(): string { return ''; }
            public function getFragment(): string { return ''; }
            public function withScheme(string $scheme): \Psr\Http\Message\UriInterface { return $this; }
            public function withUserInfo(string $user, ?string $password = null): \Psr\Http\Message\UriInterface { return $this; }
            public function withHost(string $host): \Psr\Http\Message\UriInterface { return $this; }
            public function withPort(?int $port): \Psr\Http\Message\UriInterface { return $this; }
            public function withPath(string $path): \Psr\Http\Message\UriInterface { return $this; }
            public function withQuery(string $query): \Psr\Http\Message\UriInterface { return $this; }
            public function withFragment(string $fragment): \Psr\Http\Message\UriInterface { return $this; }
            public function __toString(): string { return '//user:SECRET@evil.example/p?token=TOPSECRET'; }
        };
        $reqWithCustomUri = (new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/ok'))->withUri($customUri);
        [$sanitizedReq, $reqChanged] = $sanitizeReq->invoke(null, $reqWithCustomUri, '');
        $this->assertTrue($reqChanged);
        $this->assertSame('//evil.example/p', (string) $sanitizedReq->getUri());

        // sanitizeHandlerContext inspects private/protected properties on regular objects, Stringables, and Closures.
        $secretUrl = 'https://u:SECRET@proxy.local:8080/p?token=TOPSECRET#frag';
        $nonPublicObj = new class($secretUrl) {
            private string $priv;
            protected string $prot;
            public string $pub = 'ok';
            public function __construct(string $s)
            {
                $this->priv = $s;
                $this->prot = "via {$s}";
            }
        };
        $maskedStringable = new class($secretUrl) implements \Stringable {
            private string $hidden;
            public function __construct(string $s)
            {
                $this->hidden = $s;
            }
            public function __toString(): string
            {
                return 'looks-clean';
            }
        };
        $dirtyClosure = static function () use ($secretUrl): string {
            return $secretUrl;
        };
        $cleanClosure = static function (): string {
            return 'ok';
        };
        [$cleanCtx, $ctxChanged] = $sanitizeCtx->invoke(null, [
            'nonPublic' => $nonPublicObj,
            'masked' => $maskedStringable,
            'dirtyClosure' => $dirtyClosure,
            'cleanClosure' => $cleanClosure,
            'protoRel' => '//user:SECRET@host/a?k=1',
            'bareSep' => '://user:SECRET@host/a?k=1',
            'customUri' => $customUri,
        ], '');
        $this->assertTrue($ctxChanged);
        $this->assertInstanceOf(\stdClass::class, $cleanCtx['nonPublic']);
        $this->assertSame('https://proxy.local:8080/p', $cleanCtx['nonPublic']->priv);
        $this->assertSame('via https://proxy.local:8080/p', $cleanCtx['nonPublic']->prot);
        $this->assertSame('ok', $cleanCtx['nonPublic']->pub);
        $this->assertInstanceOf(\stdClass::class, $cleanCtx['masked']);
        $this->assertSame('https://proxy.local:8080/p', $cleanCtx['masked']->hidden);
        $this->assertSame('[redacted]', $cleanCtx['dirtyClosure']);
        $this->assertSame($cleanClosure, $cleanCtx['cleanClosure']);
        $this->assertSame('//host/a', $cleanCtx['protoRel']);
        $this->assertSame('://host/a', $cleanCtx['bareSep']);
        $this->assertSame('//evil.example/p', $cleanCtx['customUri']);

        // Private/protected getRequest or getHandlerContext on previous exception must not cause fatal Error.
        $privateMethodPrev = new class('clean prev') extends \RuntimeException {
            private function getRequest(): string { return 'private'; }
            protected function getHandlerContext(): array { return ['k' => 'v']; }
        };
        $connectWithPrivatePrev = new \GuzzleHttp\Exception\ConnectException(
            'connect failed',
            new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions'),
            $privateMethodPrev
        );
        $mockPriv = new \GuzzleHttp\Handler\MockHandler([$connectWithPrivatePrev]);
        $privClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockPriv)]),
        ]);
        try {
            $privClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertSame($connectWithPrivatePrev, $e);
        }

        // Throwing public getHandlerContext on ConnectException is treated as dirty and sanitized without crashing.
        $throwingCtxConnect = new class(
            'clean connect',
            new \GuzzleHttp\Psr7\Request('GET', 'https://api.example.com/api/sessions')
        ) extends \GuzzleHttp\Exception\ConnectException {
            /** @return array<mixed> */
            public function getHandlerContext(): array
            {
                throw new \RuntimeException('handler context exploded');
            }
        };
        $mockThrowCtx = new \GuzzleHttp\Handler\MockHandler([$throwingCtxConnect]);
        $throwCtxClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockThrowCtx)]),
        ]);
        try {
            $throwCtxClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertNotSame($throwingCtxConnect, $e);
            $this->assertSame('clean connect', $e->getMessage());
        }

        // MalformedUriException and GuzzleHttp\Exception\InvalidArgumentException are sanitized in send().
        $malformedErr = new \GuzzleHttp\Psr7\Exception\MalformedUriException("Unable to parse URI: {$secretUrl}");
        $mockMalformed = new \GuzzleHttp\Handler\MockHandler([$malformedErr]);
        $malformedClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockMalformed)]),
        ]);
        try {
            $malformedClient->request('GET', '/api/sessions');
            $this->fail('Expected MalformedUriException');
        } catch (\GuzzleHttp\Psr7\Exception\MalformedUriException $e) {
            $this->assertStringNotContainsString('SECRET', $e->getMessage());
            $this->assertStringNotContainsString('TOPSECRET', $e->getMessage());
            $this->assertSame('Unable to parse URI: https://proxy.local:8080/p', $e->getMessage());
        }

        $invalidArgErr = new \GuzzleHttp\Exception\InvalidArgumentException("Invalid URI {$secretUrl}");
        $mockInvalidArg = new \GuzzleHttp\Handler\MockHandler([$invalidArgErr]);
        $invalidArgClient = new \OpenWA\Client([
            'baseUrl' => 'https://api.example.com',
            'apiKey' => 'fixture-key',
            'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mockInvalidArg)]),
        ]);
        try {
            $invalidArgClient->request('GET', '/api/sessions');
            $this->fail('Expected GuzzleHttp InvalidArgumentException');
        } catch (\GuzzleHttp\Exception\InvalidArgumentException $e) {
            $this->assertStringNotContainsString('SECRET', $e->getMessage());
            $this->assertStringNotContainsString('TOPSECRET', $e->getMessage());
            $this->assertSame('Invalid URI https://proxy.local:8080/p', $e->getMessage());
        }
    }

    public function testRemovesCredentialHeadersFromRethrownAndRebuiltTransportExceptions(): void
    {
        $makeClient = static function (callable $handler, array $defaultHeaders = ['X-Proxy-Auth' => 'PROXY-SECRET']): \OpenWA\Client {
            return new \OpenWA\Client([
                'baseUrl' => 'https://api.example.com',
                'apiKey' => 'APIKEY-SECRET-123',
                'defaultHeaders' => $defaultHeaders,
                'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($handler)]),
            ]);
        };

        // Without query: original ConnectException keeps identity and loses credential headers.
        $thrownConnect = null;
        $connectClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) use (&$thrownConnect) {
            $thrownConnect = new \GuzzleHttp\Exception\ConnectException('refused', $req);
            return \GuzzleHttp\Promise\Create::rejectionFor($thrownConnect);
        });
        try {
            $connectClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertSame($thrownConnect, $e);
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
        }

        // With query: rebuilt ConnectException has clean URI and no credential headers.
        $thrownConnectQuery = null;
        $connectQueryClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) use (&$thrownConnectQuery) {
            $thrownConnectQuery = new \GuzzleHttp\Exception\ConnectException('refused', $req);
            return \GuzzleHttp\Promise\Create::rejectionFor($thrownConnectQuery);
        });
        try {
            $connectQueryClient->request('GET', '/api/sessions', ['limit' => 5]);
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertNotSame($thrownConnectQuery, $e);
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
            $this->assertSame('https://api.example.com/api/sessions', (string) $e->getRequest()->getUri());
        }

        // RequestException without query keeps identity and drops credential headers.
        $thrownReqEx = null;
        $reqExClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) use (&$thrownReqEx) {
            $thrownReqEx = new \GuzzleHttp\Exception\RequestException('request failed', $req);
            return \GuzzleHttp\Promise\Create::rejectionFor($thrownReqEx);
        });
        try {
            $reqExClient->request('GET', '/api/sessions');
            $this->fail('Expected RequestException');
        } catch (\GuzzleHttp\Exception\RequestException $e) {
            $this->assertSame($thrownReqEx, $e);
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
        }

        // Subclass with shadowing private $request property must not keep credentials in parent TransferException::$request.
        $shadowedConnect = null;
        $shadowedClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) use (&$shadowedConnect) {
            $shadowedConnect = new class('shadowed', $req) extends \GuzzleHttp\Exception\ConnectException {
                private \Psr\Http\Message\RequestInterface $request;

                public function __construct(string $message, \Psr\Http\Message\RequestInterface $request)
                {
                    parent::__construct($message, $request);
                    $this->request = $request;
                }

                public function getRequest(): \Psr\Http\Message\RequestInterface
                {
                    return $this->request;
                }
            };
            return \GuzzleHttp\Promise\Create::rejectionFor($shadowedConnect);
        });
        try {
            $shadowedClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
            $dump = print_r($e, true);
            $this->assertStringNotContainsString('APIKEY-SECRET', $dump);
            $this->assertStringNotContainsString('PROXY-SECRET', $dump);
        }

        // Subclass overriding getRequest() via a differently named property falls back to rebuilding without credentials.
        $overriddenClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) {
            $ex = new class('overridden', $req) extends \GuzzleHttp\Exception\ConnectException {
                private \Psr\Http\Message\RequestInterface $customReq;

                public function __construct(string $message, \Psr\Http\Message\RequestInterface $request)
                {
                    parent::__construct($message, $request);
                    $this->customReq = $request;
                }

                public function getRequest(): \Psr\Http\Message\RequestInterface
                {
                    return $this->customReq;
                }
            };
            return \GuzzleHttp\Promise\Create::rejectionFor($ex);
        });
        try {
            $overriddenClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
        }

        // Throwing getUri() on RequestInterface must still strip credential headers in sanitizeRequest fallback.
        $throwingUriClient = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) {
            $badReq = new class($req) implements \Psr\Http\Message\RequestInterface {
                public function __construct(private \Psr\Http\Message\RequestInterface $inner) {}
                public function getProtocolVersion(): string { return $this->inner->getProtocolVersion(); }
                public function withProtocolVersion(string $version): \Psr\Http\Message\MessageInterface { return new self($this->inner->withProtocolVersion($version)); }
                public function getHeaders(): array { return $this->inner->getHeaders(); }
                public function hasHeader(string $name): bool { return $this->inner->hasHeader($name); }
                public function getHeader(string $name): array { return $this->inner->getHeader($name); }
                public function getHeaderLine(string $name): string { return $this->inner->getHeaderLine($name); }
                public function withHeader(string $name, $value): \Psr\Http\Message\MessageInterface { return new self($this->inner->withHeader($name, $value)); }
                public function withAddedHeader(string $name, $value): \Psr\Http\Message\MessageInterface { return new self($this->inner->withAddedHeader($name, $value)); }
                public function withoutHeader(string $name): \Psr\Http\Message\MessageInterface { return new self($this->inner->withoutHeader($name)); }
                public function getBody(): \Psr\Http\Message\StreamInterface { return $this->inner->getBody(); }
                public function withBody(\Psr\Http\Message\StreamInterface $body): \Psr\Http\Message\MessageInterface { return new self($this->inner->withBody($body)); }
                public function getRequestTarget(): string { return $this->inner->getRequestTarget(); }
                public function withRequestTarget(string $requestTarget): \Psr\Http\Message\RequestInterface { return new self($this->inner->withRequestTarget($requestTarget)); }
                public function getMethod(): string { return $this->inner->getMethod(); }
                public function withMethod(string $method): \Psr\Http\Message\RequestInterface { return new self($this->inner->withMethod($method)); }
                public function getUri(): \Psr\Http\Message\UriInterface { throw new \RuntimeException('broken uri'); }
                public function withUri(\Psr\Http\Message\UriInterface $uri, bool $preserveHost = false): \Psr\Http\Message\RequestInterface { return $this->inner->withUri($uri, $preserveHost); }
            };
            return \GuzzleHttp\Promise\Create::rejectionFor(new \GuzzleHttp\Exception\ConnectException('bad uri', $badReq));
        });
        try {
            $throwingUriClient->request('GET', '/api/sessions');
            $this->fail('Expected ConnectException');
        } catch (\GuzzleHttp\Exception\ConnectException $e) {
            $this->assertFalse($e->getRequest()->hasHeader('X-API-Key'));
            $this->assertFalse($e->getRequest()->hasHeader('X-Proxy-Auth'));
        }
    }

    public function testTransportAndApiExceptionsShowNoCredentialOrQueryInPrintR(): void
    {
        $previous = ini_set('zend.exception_ignore_args', '0');
        try {
            $makeClient = static function ($handlerOrMock): \OpenWA\Client {
                return new \OpenWA\Client([
                    'baseUrl' => 'https://api.example.com',
                    'apiKey' => 'APIKEY-SECRET-123',
                    'defaultHeaders' => ['X-Proxy-Auth' => 'PROXY-SECRET'],
                    'httpClient' => new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($handlerOrMock)]),
                ]);
            };

            $assertCleanDump = function (\Throwable $e, string $expectedFrame): void {
                $dump = print_r($e, true);
                foreach (['APIKEY-SECRET', 'PROXY-SECRET', 'INVITE-SECRET'] as $secret) {
                    $this->assertStringNotContainsString($secret, $dump, "print_r leaked {$secret}");
                }
                $this->assertGreaterThan(0, count($e->getTrace()));
                $this->assertStringContainsString($expectedFrame, $e->getTraceAsString());
            };

            // (1) ConnectException with previous and query.
            $c1 = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) {
                return \GuzzleHttp\Promise\Create::rejectionFor(
                    new \GuzzleHttp\Exception\ConnectException('refused', $req, new \RuntimeException('cert'))
                );
            });
            try {
                $c1->groups->joinInfo('s1', 'INVITE-SECRET');
                $this->fail('Expected ConnectException');
            } catch (\GuzzleHttp\Exception\ConnectException $e) {
                $assertCleanDump($e, 'send(');
            }

            // (2) ConnectException without query.
            $c2 = $makeClient(static function (\Psr\Http\Message\RequestInterface $req) {
                return \GuzzleHttp\Promise\Create::rejectionFor(
                    new \GuzzleHttp\Exception\ConnectException('refused', $req, new \RuntimeException('cert'))
                );
            });
            try {
                $c2->sessions->list();
                $this->fail('Expected ConnectException');
            } catch (\GuzzleHttp\Exception\ConnectException $e) {
                $assertCleanDump($e, 'send(');
            }

            // (3) 404 OpenWAApiException on joinInfo.
            $c3 = $makeClient(new \GuzzleHttp\Handler\MockHandler([
                new \GuzzleHttp\Psr7\Response(404, ['Content-Type' => 'application/json'], '{"statusCode":404,"message":"not found"}'),
            ]));
            try {
                $c3->groups->joinInfo('s1', 'INVITE-SECRET');
                $this->fail('Expected OpenWAApiException');
            } catch (\OpenWA\Exceptions\OpenWAApiException $e) {
                $assertCleanDump($e, 'send(');
            }

            // (4) 200 text/html on joinInfo (requestArray).
            $c4 = $makeClient(new \GuzzleHttp\Handler\MockHandler([
                new \GuzzleHttp\Psr7\Response(200, ['Content-Type' => 'text/html'], '<html>portal</html>'),
            ]));
            try {
                $c4->groups->joinInfo('s1', 'INVITE-SECRET');
                $this->fail('Expected OpenWAException');
            } catch (\OpenWA\Exceptions\OpenWAException $e) {
                $assertCleanDump($e, 'request(');
            }

            // (5) 200 text/html on HttpExecutor::request(..., allowText: false).
            $mock5 = new \GuzzleHttp\Handler\MockHandler([
                new \GuzzleHttp\Psr7\Response(200, ['Content-Type' => 'text/html'], '<html>portal</html>'),
            ]);
            $exec5 = new \OpenWA\Http\HttpExecutor(
                'https://api.example.com',
                'APIKEY-SECRET-123',
                30.0,
                new \GuzzleHttp\Client(['handler' => \GuzzleHttp\HandlerStack::create($mock5)]),
                ['X-Proxy-Auth' => 'PROXY-SECRET']
            );
            try {
                $exec5->request('GET', '/api/sessions/s1/groups/join-info', ['code' => 'INVITE-SECRET'], null, null, false);
                $this->fail('Expected OpenWAException');
            } catch (\OpenWA\Exceptions\OpenWAException $e) {
                $assertCleanDump($e, 'request(');
            }

            // (6) Empty id on joinInfo (encodeSegment).
            $c6 = $makeClient(new \GuzzleHttp\Handler\MockHandler([]));
            try {
                $c6->groups->joinInfo('', 'INVITE-SECRET');
                $this->fail('Expected InvalidArgumentException');
            } catch (\InvalidArgumentException $e) {
                $assertCleanDump($e, 'encodeSegment(');
            }

            // (7) Direct HttpExecutor::__construct failure leaves API key and defaultHeaders out of trace.
            try {
                new \OpenWA\Http\HttpExecutor(
                    'https://api.example.com',
                    'APIKEY-SECRET-123',
                    -1.0,
                    null,
                    ['X-Proxy-Auth' => 'PROXY-SECRET']
                );
                $this->fail('Expected OpenWAException');
            } catch (\OpenWA\Exceptions\OpenWAException $e) {
                $assertCleanDump($e, 'normalizeTimeout(');
            }
        } finally {
            ini_set('zend.exception_ignore_args', $previous === false ? '0' : $previous);
        }
    }
}
