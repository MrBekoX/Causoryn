<?php

class Post
{
    public function title(string $t): string
    {
        return Util::clean($t);
    }
}
