<?php

namespace Acme;

use Acme\Compat\Slugger;

class Post
{
    public function permalink(string $t): string { return Slugger::slug($t); }
}
