<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class ListController extends AbstractController
{
    #[Route('/list/{page?}')]
    public function a(?int $page = null): Response
    {
        return new Response('a');
    }

    #[Route('/other/{page?1}')]
    public function b(int $page): Response
    {
        return new Response('b');
    }

    #[Route('/both/{page<\d+>?1}')]
    public function c(int $page): Response
    {
        return new Response('c');
    }
}
