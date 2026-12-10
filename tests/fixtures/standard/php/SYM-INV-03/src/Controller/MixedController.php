<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/mixed')]
final class MixedController extends AbstractController
{
    public function __invoke(): Response
    {
        return new Response('__invoke');
    }

    #[Route('/list')]
    public function list(): Response
    {
        return new Response('list');
    }
}
