<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase as BaseTestCase;

final class AliasBaseTest extends BaseTestCase
{
    public function testAlias(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
