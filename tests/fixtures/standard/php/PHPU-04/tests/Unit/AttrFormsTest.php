<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes;
use PHPUnit\Framework\Attributes\Test as T;
use PHPUnit\Framework\TestCase;

final class AttrFormsTest extends TestCase
{
    #[\PHPUnit\Framework\Attributes\Test]
    public function fqTest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    #[T]
    public function aliasTest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    #[Attributes\Test]
    public function nsTest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
