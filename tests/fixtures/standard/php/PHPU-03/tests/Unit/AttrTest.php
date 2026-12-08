<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

final class AttrTest extends TestCase
{
    #[Test]
    public function adds_numbers(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    #[Test]
    public function testAlso(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function notATest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
