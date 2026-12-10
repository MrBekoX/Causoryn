<?php

use Illuminate\Support\Facades\Route;
use App\Handlers;

Route::get('/users', [Handlers::USERS, 'index']);
