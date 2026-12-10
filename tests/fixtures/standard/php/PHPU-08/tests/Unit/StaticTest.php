<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class StaticTest extends TestCase
{
    public static function testStatic(): void
    {
        self::assertTrue(true);
    }

    public function testNormal(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
