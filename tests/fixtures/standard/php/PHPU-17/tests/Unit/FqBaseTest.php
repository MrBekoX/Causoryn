<?php

namespace Tests\Unit;

use App\Calc;

final class FqBaseTest extends \PHPUnit\Framework\TestCase
{
    public function testFq(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
