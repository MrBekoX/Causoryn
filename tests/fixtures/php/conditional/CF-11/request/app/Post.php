<?php

class Post
{
    public function slug(string $t): string
    {
        return str_slug($t) . str_title($t) . plain_helper();
    }
}
