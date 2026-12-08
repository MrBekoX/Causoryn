<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class CalcTests extends TestCase
{
    public function testAdd(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
