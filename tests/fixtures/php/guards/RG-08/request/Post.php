<?php

class Post
{
    public function permalink(string $t): string { return Slugger::slug($t); }
}
