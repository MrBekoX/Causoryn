<?php

namespace Tests\Unit;

use App\Attribute\Test;
use App\Calc;
use PHPUnit\Framework\TestCase;

final class OwnAttrTest extends TestCase
{
    #[Test]
    public function notReallyATest(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function testReal(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
