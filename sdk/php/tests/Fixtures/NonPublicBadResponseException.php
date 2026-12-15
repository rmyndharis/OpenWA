<?php

declare(strict_types=1);

namespace OpenWA\Tests\Fixtures;

use GuzzleHttp\Exception\BadResponseException;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;

final class NonPublicBadResponseException extends BadResponseException
{
    /** @param array<mixed> $handlerContext */
    private function __construct(
        string $message,
        RequestInterface $request,
        ResponseInterface $response,
        array $handlerContext = []
    ) {
        parent::__construct($message, $request, $response, null, $handlerContext);
    }

    /** @param array<mixed> $handlerContext */
    public static function make(
        string $message,
        RequestInterface $request,
        ResponseInterface $response,
        array $handlerContext = []
    ): self {
        return new self($message, $request, $response, $handlerContext);
    }
}
