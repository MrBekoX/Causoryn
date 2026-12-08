<?php

namespace Tests\Unit;

use App\Calc;

final class ChildTest extends ParentTest
{
    public function testChild(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
