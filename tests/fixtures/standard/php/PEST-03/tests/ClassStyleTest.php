<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class ClassStyleTest extends TestCase
{
    public function testClassStyle(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
