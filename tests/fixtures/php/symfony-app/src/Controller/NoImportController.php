<?php

namespace App\Controller;

#[Route('/legacy')]
final class NoImportController
{
    #[Route('/list', methods: ['GET'])]
    public function list(): void
    {
    }
}
