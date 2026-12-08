<?php

use App\Calc;
use PHPUnit\Framework\TestCase;

final class GlobalTest extends TestCase
{
    public function testGlobal(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
