<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\Depends;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\Attributes\TestDox;
use PHPUnit\Framework\TestCase;

#[CoversClass(Calc::class)]
final class MetaTest extends TestCase
{
    #[Group('fast')]
    #[Test]
    public function testFirst(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    #[Depends('testFirst')]
    #[TestDox('Second step')]
    public function testSecond(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
