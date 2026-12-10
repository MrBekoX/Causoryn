<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class ProviderTest extends TestCase
{
    #[DataProvider('additionProvider')]
    public function testAdds(int $a, int $b, int $expected): void
    {
        $this->assertSame($expected, Calc::add($a, $b));
    }

    public static function additionProvider(): array
    {
        return [[1, 2, 3], [2, 2, 4]];
    }
}
