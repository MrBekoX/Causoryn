<?php

namespace Tests\Concerns;

use App\Calc;

trait ChecksMath
{
    public function testSharedMath(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
