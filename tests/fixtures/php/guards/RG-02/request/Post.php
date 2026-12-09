<?php

class Post
{
    public function permalink(string $title): string
    {
        return Slugger::slug($title);
    }
}
