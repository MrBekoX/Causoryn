<?php

namespace Tests\Unit;

use App\Calc;

final class PlainTest
{
    public function testNothing(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
