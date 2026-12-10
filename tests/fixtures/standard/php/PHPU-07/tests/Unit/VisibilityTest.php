<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

final class VisibilityTest extends TestCase
{
    public function testPublic(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    protected function testProtected(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    private function testPrivate(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    #[Test]
    protected function markedProtected(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
