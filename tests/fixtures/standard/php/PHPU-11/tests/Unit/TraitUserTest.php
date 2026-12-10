<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;
use Tests\Concerns\ChecksMath;

final class TraitUserTest extends TestCase
{
    use ChecksMath;

    public function testOwn(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
