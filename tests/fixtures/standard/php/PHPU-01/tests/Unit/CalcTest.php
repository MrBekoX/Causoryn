<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class CalcTest extends TestCase
{
    public function testAdd(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function test_it_adds_numbers(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function test(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function testing(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function testsPlural(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
