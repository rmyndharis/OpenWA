<?php

declare(strict_types=1);

namespace OpenWA\Tests\Fixtures;

use GuzzleHttp\Exception\RequestException;
use Psr\Http\Message\RequestInterface;

final class NonPublicRequestException extends RequestException
{
    private function __construct(string $message, RequestInterface $request)
    {
        if (method_exists(RequestException::class, 'getResponse')) {
            parent::__construct($message, $request);
        } else {
            parent::__construct($message, $request, 0, null);
        }
    }

    public static function make(string $message, RequestInterface $request): self
    {
        return new self($message, $request);
    }
}
