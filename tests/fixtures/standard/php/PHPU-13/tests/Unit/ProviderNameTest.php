<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class ProviderNameTest extends TestCase
{
    #[DataProvider('testCases')]
    public function testAdds(int $a): void
    {
        $this->assertSame($a, Calc::add($a, 0));
    }

    public static function testCases(): array
    {
        return [[1], [2]];
    }
}
