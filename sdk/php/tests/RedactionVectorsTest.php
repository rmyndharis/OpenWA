<?php

declare(strict_types=1);

namespace OpenWA\Tests;

use OpenWA\Http\HttpExecutor;
use PHPUnit\Framework\TestCase;

class RedactionVectorsTest extends TestCase
{
    /**
     * @return array<string, mixed>
     */
    private static function loadVectors(): array
    {
        $raw = file_get_contents(__DIR__ . '/Fixtures/redaction-vectors.json');
        self::assertIsString($raw);
        /** @var array<string, mixed> $decoded */
        $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        return $decoded;
    }

    /**
     * @param array<string, mixed> $cc
     */
    private static function buildCapInput(array $cc): string
    {
        $total = (int) $cc['totalBytes'];
        $fill = (string) $cc['fillUnit'];
        $token = (string) $cc['token'];
        $insertAt = (int) $cc['insertAt'];
        $repeats = (int) ceil($total / strlen($fill));
        $base = substr(str_repeat($fill, $repeats), 0, $total);
        return substr_replace($base, $token, $insertAt, strlen($token));
    }

    public function testRedactionVectorCases(): void
    {
        $vectors = self::loadVectors();
        $redact = new \ReflectionMethod(HttpExecutor::class, 'redactMessageUrls');

        foreach ($vectors['cases'] as $tc) {
            $got = (string) $redact->invoke(null, (string) $tc['text'], (string) $tc['requestUrl']);
            $expectBy = $tc['expectBy'] ?? [];
            if (is_array($expectBy) && array_key_exists('php', $expectBy)) {
                $this->assertSame((string) $expectBy['php'], $got, "Failed expectBy[php] for {$tc['id']}");
                continue;
            }
            $this->assertSame((string) $tc['expect'], $got, "Failed case {$tc['id']}");
            foreach ($tc['absent'] as $sub) {
                $this->assertStringNotContainsString((string) $sub, $got, "Case {$tc['id']} kept {$sub}");
            }
        }
    }

    public function testRedactionVectorScaling(): void
    {
        $vectors = self::loadVectors();
        $maxStepsPerUnit = (int) $vectors['maxStepsPerUnit'];
        $counted = new \ReflectionMethod(HttpExecutor::class, 'redactMessageUrlsCounted');

        foreach ($vectors['scaling'] as $sc) {
            $unit = (string) $sc['unit'];
            $repeats = max(1, intdiv((int) $sc['bytes'], strlen($unit)));
            $text = str_repeat($unit, $repeats);
            /** @var array{0: string, 1: int} $res */
            $res = $counted->invoke(null, $text, '');
            $steps = $res[1];
            $limit = $maxStepsPerUnit * strlen($text);
            $this->assertLessThanOrEqual(
                $limit,
                $steps,
                "Scaling {$sc['id']} exceeded step limit ({$steps} > {$limit})"
            );
        }
    }

    public function testRedactionVectorCap(): void
    {
        $vectors = self::loadVectors();
        $maxUnits = (int) $vectors['maxInputUnits'];
        $redact = new \ReflectionMethod(HttpExecutor::class, 'redactMessageUrls');

        foreach ($vectors['cap'] as $cc) {
            $text = self::buildCapInput($cc);
            $got = (string) $redact->invoke(null, $text, '');
            if (!empty($cc['expectMarkerOnly'])) {
                $this->assertSame(" [truncated {$cc['totalBytes']} bytes]", $got, "Failed cap {$cc['id']}");
                continue;
            }
            $this->assertMatchesRegularExpression('/ \[truncated \d+ bytes\]$/', $got, "Missing marker in {$cc['id']}");
            $this->assertLessThanOrEqual($maxUnits + 64, strlen($got), "Output too long in {$cc['id']}");
            foreach ($cc['expectPresent'] as $sub) {
                $this->assertStringContainsString((string) $sub, $got, "Cap {$cc['id']} missing {$sub}");
            }
            foreach ($cc['absent'] as $sub) {
                $this->assertStringNotContainsString((string) $sub, $got, "Cap {$cc['id']} kept {$sub}");
            }
        }
    }
}
