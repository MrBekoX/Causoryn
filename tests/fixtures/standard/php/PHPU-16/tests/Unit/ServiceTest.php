<?php

namespace Tests\Unit;

use App\Calc;

final class ServiceTest extends BaseCase
{
    public function testService(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
