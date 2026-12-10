<?php

namespace Tests\Unit;

use App\Calc;
use PHPUnit\Framework\TestCase;

final class NoImportAttrTest extends TestCase
{
    #[Test]
    public function missingImport(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }

    public function testReal(): void
    {
        $this->assertSame(3, Calc::add(1, 2));
    }
}
