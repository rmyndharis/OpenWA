<?php

declare(strict_types=1);

namespace OpenWA\Tests\Fixtures;

use GuzzleHttp\Exception\TransferException;
use Psr\Http\Message\RequestInterface;

final class NonPublicTransferException extends TransferException
{
    private function __construct(string $message, RequestInterface $request)
    {
        if (method_exists(TransferException::class, 'getRequest')) {
            parent::__construct($message, $request);
        } else {
            parent::__construct($message);
        }
    }

    public static function create(string $message, RequestInterface $request): self
    {
        return new self($message, $request);
    }
}
