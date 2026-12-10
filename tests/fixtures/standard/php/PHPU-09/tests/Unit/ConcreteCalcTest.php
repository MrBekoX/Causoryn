<?php

namespace Tests\Unit;

use App\Calc;

final class ConcreteCalcTest extends AbstractCalcTest
{
    public function testOwn(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    protected function subject(): object
    {
        return new \stdClass();
    }
}
