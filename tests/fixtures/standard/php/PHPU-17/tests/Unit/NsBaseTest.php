<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework;

final class NsBaseTest extends Framework\TestCase
{
    public function testNs(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
