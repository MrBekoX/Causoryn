<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class AnnotTest extends TestCase
{
    /**
     * @test
     */
    public function adds_numbers(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    /**
     * Adds.
     *
     * @test
     */
    public function alsoAdds(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
