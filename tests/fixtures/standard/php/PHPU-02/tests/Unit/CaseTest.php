<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class CaseTest extends TestCase
{
    public function testReal(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function TestUpper(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function TESTSHOUT(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function tEstMixed(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function helper(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function atest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
