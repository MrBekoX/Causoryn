<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

abstract class AbstractCalcTest extends TestCase
{
    public function testShared(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    abstract protected function subject(): object;
}
