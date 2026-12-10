<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class NotAnnotTest extends TestCase
{
    /**
     * @testdox Adds numbers
     */
    public function describes(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    /**
     * @testWith [1, 2]
     */
    public function withData(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    /**
     * This is a test helper.
     */
    public function prose(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
