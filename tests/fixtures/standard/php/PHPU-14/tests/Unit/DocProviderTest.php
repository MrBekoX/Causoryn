<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class DocProviderTest extends TestCase
{
    /**
     * @dataProvider additionProvider
     * @test
     */
    public function adds(int $a): void
    {
        $this->assertSame($a, Calc::add($a, 0));
    }

    public static function additionProvider(): array
    {
        return [[1], [2]];
    }
}
