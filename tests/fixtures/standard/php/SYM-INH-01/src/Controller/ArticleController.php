<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/articles')]
final class ArticleController extends BaseCrudController
{
    #[Route('/extra')]
    public function extra(): Response
    {
        return new Response('extra');
    }
}
