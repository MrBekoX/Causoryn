<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

class ParentTest extends TestCase
{
    public function testParent(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
